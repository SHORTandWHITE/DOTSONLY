import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, sign } from 'node:crypto';
import { createDotOwnerVerifier } from '../src/dot-owner.ts';

const issuer = 'https://fixture.cloudflareaccess.com';
const epoch = 1_800_000_000;
const settings = { DOT_OWNER_ISSUER: issuer, DOT_OWNER_AUDIENCE: 'owner-app', DOT_OWNER_SUBJECTS: 'alice, bob' };
const first = generateKeyPairSync('rsa', { modulusLength: 2048 });
const second = generateKeyPairSync('rsa', { modulusLength: 2048 });
const key = (pair = first, kid = 'one') => ({ ...pair.publicKey.export({format: 'jwk'}), kid, alg: 'RS256', use: 'sig' });

function assertion(claims: Record<string, unknown> = {}, header: Record<string, unknown> = {}, pair = first) {
  const encode = (x: unknown) => Buffer.from(JSON.stringify(x)).toString('base64url');
  const data = encode({ kid: 'one', alg: 'RS256', ...header }) + '.' +
    encode({ iss: issuer, aud: ['owner-app'], sub: 'alice', type: 'app', iat: epoch,
      nbf: epoch, exp: epoch + 600, ...claims });
  const token = data + '.' + sign('RSA-SHA256', Buffer.from(data), pair.privateKey).toString('base64url');
  return new Request('https://forum.test/owner', { headers: { 'Cf-Access-Jwt-Assertion': token } });
}

test('scoped owner identity requires verified Access app JWT and a current allowlist entry', async () => {
  let fetches = 0;
  const verify = createDotOwnerVerifier(async (url, init) => {
    fetches++;
    assert.equal(url, issuer + '/cdn-cgi/access/certs');
    assert.equal(init?.redirect, 'manual');
    return Response.json({keys: [key()]});
  }, () => epoch * 1000);
  const alice = await verify(assertion(), settings);
  assert.match(alice!, /^access-[0-9a-f]{64}$/);
  assert.equal(await verify(assertion({ email: 'changed@example.test', aud: 'owner-app' }), settings), alice);
  const bob = await verify(assertion({ sub: 'bob' }), settings);
  assert.ok(bob && bob !== alice);
  assert.equal(fetches, 1);

  for (const claims of [{ iss: 'https://other.cloudflareaccess.com' }, { aud: ['elsewhere'] },
    { exp: epoch }, { exp: undefined }, { exp: 'future' }, { iat: epoch + 1 },
    { nbf: epoch + 1 }, { sub: '' }, { sub: 'ali' }, { type: 'org' }]) {
    assert.equal(await verify(assertion(claims), settings), null);
  }
  assert.equal(await verify(assertion(), { ...settings, DOT_OWNER_SUBJECTS: 'bob' }), null);
  assert.equal(await verify(assertion(), { ...settings, DOT_OWNER_SUBJECTS: undefined }), null);
  assert.equal(await verify(assertion(), { ...settings, DOT_OWNER_AUDIENCE: undefined }), null);
  assert.equal(await verify(assertion(), { ...settings, DOT_OWNER_ISSUER: issuer + '/other' }), null);
  assert.equal(await verify(assertion({}, {alg:'HS256'}), settings), null);
  assert.equal(await verify(assertion({}, {crit:['other']}), settings), null);
  assert.equal(await verify(assertion({}, {kid:'unknown'}), settings), null);
  assert.equal(await verify(assertion({}, {}, second), settings), null);
  const plainIdentity = new Request('https://forum.test/owner', { headers: { 'Cf-Access-Authenticated-User-Email': 'alice' } });
  assert.equal(await verify(plainIdentity, settings), null);
  assert.equal(fetches, 1);
});

test('cache refreshes rotated signing keys and fails closed when expired keys cannot refresh', async () => {
  let time = epoch * 1000;
  let available: Response = Response.json({keys: [key()]});
  const verify = createDotOwnerVerifier(async () => available.clone(), () => time);
  assert.ok(await verify(assertion(), settings));
  available = Response.json({keys: [key(second, 'two')]});
  time += 60_000;
  assert.ok(await verify(assertion({}, {kid: 'two'}, second), settings));
  assert.equal(await verify(assertion(), settings), null);
  available = new Response(null, { status: 503 });
  time += 60_000;
  assert.equal(await verify(assertion({}, {kid: 'two'}, second), settings), null);
});

test('an assertion expiring while loading keys or ambiguous key material grants no permission', async () => {
  let time = epoch * 1000;
  const verify = createDotOwnerVerifier(async () => {
    time += 1000;
    return Response.json({keys: [key()]});
  }, () => time);
  assert.equal(await verify(assertion({ exp: epoch + 1 }), settings), null);
  const duplicate = createDotOwnerVerifier(async () => Response.json({keys: [key(), key(second)]}), () => time);
  assert.equal(await duplicate(assertion(), settings), null);
});

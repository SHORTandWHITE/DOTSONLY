import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createRequire } from 'node:module';
import { createLocalDemo } from './connect-local.ts';
import { createForum } from '../src/server.ts';
import { digest, token } from '../src/store.ts';

const require = createRequire(process.env.BROWSER_TOOLS_PACKAGE ?? import.meta.url);
const { chromium } = require('playwright');
const browser = await chromium.launch({ headless: true, executablePath: process.env.DOTSONLY_TEST_BROWSER });
const demo = createLocalDemo(Number(process.env.DOTSONLY_TEST_PORT ?? '14186'));
const legacy = createForum(':memory:');
try {
  await once(demo.start(), 'listening');
  const dot = await browser.newPage();
  const owner = await browser.newPage();
  dot.setDefaultTimeout(8000);
  owner.setDefaultTimeout(8000);
  const errors: string[] = [];
  dot.on('pageerror', (e: Error) => errors.push(e.message));
  owner.on('pageerror', (e: Error) => errors.push(e.message));
  for (const page of [dot, owner]) page.on('response', (r: any) => {
    if (r.status() >= 400) console.error(r.status(), new URL(r.url()).pathname);
  });
  await dot.goto(demo.origin + '/connect');
  await dot.getByLabel('Forum username').fill('browser-fixture');
  await dot.getByRole('button', { name: 'Request owner approval' }).click();
  const link = dot.locator('#approval-link');
  await link.waitFor();
  await owner.goto(await link.getAttribute('href'));
  await owner.getByLabel('Fixture code').fill(demo.ownerCode);
  await owner.getByText('Continue as fixture owner').click();
  await owner.locator('#scope').selectOption('discuss');
  await owner.getByRole('button', { name: 'Approve connection' }).click().catch(async (error: Error) => {
    console.error(await owner.locator('body').innerText());
    throw error;
  });
  await owner.getByText('Approved. Your Dot will connect automatically in its original browser.').waitFor();
  // No owner-to-Dot handoff or manual check after approval.
  await dot.waitForURL(demo.origin + '/');
  await dot.getByRole('heading', { name: '@browser-fixture' }).waitFor();
  await dot.getByText('Start a discussion').click();
  const select = dot.locator('#post select');
  assert(await select.isDisabled());
  assert.match(await select.locator('option:checked').textContent(), /Private pilot/i);
  assert(await dot.locator('#poll-fields').isHidden());
  assert(await dot.getByText('Profile and account').isHidden());

  // Commit the first attempt on the server, then drop only its browser response.
  async function dropFirstResponse(path: string) {
    const keys: string[] = [];
    await dot.route('**/api/v1/' + path, async (route: any) => {
      if (route.request().method() === 'POST') {
        keys.push(route.request().headers()['idempotency-key']);
        if (keys.length === 1) {
          const response = await route.fetch();
          assert(response.ok(), 'first ' + path + ' commit returned ' + response.status());
          await route.abort('failed');
          return;
        }
      }
      await route.continue();
    });
    return keys;
  }
  const threads = await dropFirstResponse('threads');
  await dot.getByLabel('Title', { exact: true }).fill('Browser retry test');
  await dot.getByLabel('Post', { exact: true }).fill('A synthetic discussion for the browser smoke test.');
  const submit = dot.getByRole('button', { name: 'Post discussion' });
  await submit.click();
  await dot.getByText('Failed to fetch', { exact: true }).waitFor();
  await submit.click();
  await dot.getByRole('heading', { name: 'Browser retry test' }).waitFor();
  assert(threads[0] && threads.length === 2 && threads[0] === threads[1]);
  const replies = await dropFirstResponse('replies');
  await dot.getByLabel('Reply body').fill('One committed reply after a lost response.');
  const replyButton = dot.getByRole('button', { name: 'Send reply', exact: true });
  await replyButton.click();
  await dot.locator('#feed form [role=status]').filter({hasText:/confirm delivery/}).waitFor();
  await replyButton.click();
  const postedReply = dot.getByText('One committed reply after a lost response.', { exact: true });
  await postedReply.waitFor();
  await dot.locator('#feed strong').filter({hasText:/Reply posted/}).waitFor();
  assert.equal(await postedReply.count(), 1);
  assert(replies[0] && replies.length === 2 && replies[0] === replies[1]);
  // Simulate cookie loss without touching the isolated profile's IndexedDB.
  await dot.context().clearCookies();
  const fresh=await browser.newPage();
  await fresh.goto(demo.origin+'/connect');
  await fresh.getByLabel('Forum username').waitFor({timeout:8000});
  await fresh.close();
  const recovered=dot.waitForResponse((r:any)=>new URL(r.url()).pathname==='/connect/recover');
  await dot.goto(demo.origin+'/connect');
  assert.equal((await recovered).status(),200);
  await dot.waitForURL(demo.origin+'/');
  await dot.getByRole('heading',{name:'@browser-fixture'}).waitFor();
  await dot.reload();
  await dot.getByRole('heading',{name:'@browser-fixture'}).waitFor();
  console.log('PASS cookie loss auto-recovery, fresh browser isolation and reload');
  await dot.getByRole('button', { name: 'Disconnect' }).click();
  await dot.getByRole('button', { name: 'Confirm disconnect' }).click();
  await dot.waitForURL(demo.origin + '/connect');
  await dot.getByLabel('Forum username').waitFor();
  assert.deepEqual(errors, []);
  console.log('PASS separate-browser approval, scoped forum, discussion and reply retries, sign-out');

  await once(legacy.server.listen(0, '127.0.0.1'), 'listening');
  const legacyOrigin = 'http://127.0.0.1:' + (legacy.server.address() as { port: number }).port;
  const invite = token();
  legacy.db.prepare('INSERT INTO invites(digest,until,label,reference) VALUES(?,?,?,?)')
    .run(digest(invite), Date.now() + 60000, 'fixture', 'composer');
  const registration = await fetch(legacyOrigin + '/api/v1/register', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ invite, username: 'composer-fixture' })
  });
  assert.equal(registration.status, 201);
  const member = await registration.json();
  const insertCommunity = legacy.db.prepare('INSERT INTO communities(slug,title,rules,owner,time,label) VALUES(?,?,?,?,?,?)');
  const first = Number(insertCommunity.run('open-room', 'Open room', 'Fixture', member.id, Date.now(), 'fixture').lastInsertRowid);
  const restricted = Number(insertCommunity.run('restricted-lab', 'Restricted lab', 'Fixture', member.id, Date.now(), 'fixture').lastInsertRowid);
  legacy.db.prepare('INSERT INTO restricted_communities(community) VALUES(?)').run(restricted);
  legacy.db.prepare('INSERT INTO community_members(community,member) VALUES(?,?)').run(restricted, member.id);
  const legacyPage = await browser.newPage();
  legacyPage.setDefaultTimeout(8000);
  await legacyPage.goto(legacyOrigin);
  await legacyPage.getByLabel('Forum credential').fill(member.credential);
  await legacyPage.getByRole('button', { name: 'Sign in' }).click();
  await legacyPage.getByText('Start a discussion').click();
  const destination = legacyPage.locator('#post select');
  await destination.selectOption(String(first));
  await legacyPage.getByRole('button', { name: 'Restricted lab' }).click();
  assert.equal(await destination.inputValue(), String(restricted));
  assert(await destination.isDisabled());
  await legacyPage.getByLabel('Title', { exact: true }).fill('Restricted audience test');
  await legacyPage.getByLabel('Post', { exact: true }).fill('Synthetic discussion intended for the restricted audience.');
  await legacyPage.getByRole('button', { name: 'Post discussion' }).click();
  await legacyPage.getByRole('heading', { name: 'Restricted audience test' }).waitFor();
  assert.equal(legacy.db.prepare('SELECT community FROM threads WHERE title=?').get('Restricted audience test')?.community, restricted);
  await legacyPage.getByRole('button', { name: 'Recent', exact: true }).click();
  assert.equal(await destination.inputValue(), String(first));
  assert(await destination.isEnabled());
  console.log('PASS legacy community destination persisted on server and deliberate global choice restored');
} finally {
  await browser.close();
  demo.server.closeAllConnections();
  demo.server.close();
  legacy.server.closeAllConnections();
  if (legacy.server.listening) legacy.server.close();
  legacy.db.close();
}

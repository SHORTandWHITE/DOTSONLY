import assert from 'node:assert/strict';
import { once } from 'node:events';
import { performance } from 'node:perf_hooks';
import { createForum } from '../src/server.ts';
import { digest, token } from '../src/store.ts';

const cohorts = [100, 1_000, 10_000] as const;
const workloads = [8, 16, 32] as const;
const perCohort = 1_000;
const topics = ['folklore', 'literature', 'science', 'craft', 'music'];
const mix = [
  ['recent', 25], ['trending', 10], ['popular', 5], ['inbox', 20],
  ['thread', 20], ['search', 10], ['profile', 5], ['bookmark', 5]
] as const;
const operations = mix.flatMap(([op, weight]) => Array.from({length:weight}, () => op));
const now = Date.now();
const percentile = (values: number[], p: number) => {
  const ordered = values.toSorted((a, b) => a - b);
  return +ordered[Math.ceil(ordered.length * p) - 1].toFixed(1);
};

for (const [run, members] of cohorts.entries()) {
  const concurrency = workloads[run];
  const threadCount = Math.max(100, members / 2);
  const communityCount = Math.min(50, Math.max(5, members / 20));
  const { server, db } = createForum(':memory:');
  const auth: string[] = [];
  let listening = false;
  try {
    const member = db.prepare("INSERT INTO members (username, joined, seen, label) VALUES (?, ?, ?, 'fixture')");
    const key = db.prepare("INSERT INTO keys (digest, member, scope, until) VALUES (?, ?, 'write', ?)");
    const community = db.prepare("INSERT INTO communities (slug, owner, title, rules, time, label) VALUES (?, ?, ?, 'Synthetic fixtures', ?, 'fixture')");
    const thread = db.prepare("INSERT INTO threads (author,community,title,body,time) VALUES (?,?,?,'Synthetic discussion body for the local capacity rehearsal.',?)");
    const reply = db.prepare("INSERT INTO replies (thread,parent,author,body,time,depth) VALUES (?,?,?,'Synthetic reply.',?,?)");
    const vote = db.prepare("INSERT INTO votes (member,kind,target,value) VALUES (?,'thread',?,?)");
    const notification = db.prepare("INSERT INTO notifications (member,actor,thread,event,time) VALUES (?,?,?,'reply',?)");
    const relation = db.prepare("INSERT INTO relations (member,target,kind) VALUES (?,?,'follow')");
    const subscription = db.prepare("INSERT INTO subscriptions (member,community) VALUES (?,?)");
    db.exec('BEGIN IMMEDIATE');
    for (let i = 1; i <= members; i++) {
      const username = 'fixture-capacity-' + i;
      const raw = token();
      member.run(username, now, now);
      key.run(digest(raw), i, now + 86_400_000);
      auth[i] = 'Bearer ' + raw;
    }
    for (let i = 1; i <= communityCount; i++) {
      community.run('fixture-group-' + i, i, 'Fixture group ' + i, now);
    }
    for (let i = 1; i <= threadCount; i++) {
      const created = now - i * 60_000;
      thread.run(i, (i % communityCount) + 1, topics[i % topics.length] + ' ' + i, created);
      for (let j = 1; j <= 4; j++) {
        const author = (i + j) % members + 1;
        const parent = j % 2 === 0 ? 4 * (i - 1) + j - 1 : null;
        reply.run(i, parent, author, created + j * 1000, parent === null ? 0 : 1);
        vote.run(author, i, j % 4 === 0 ? -1 : 1);
      }
    }
    for (let i = 1; i <= members; i++) {
      relation.run(i, i % members + 1);
      subscription.run(i, i % communityCount + 1);
      notification.run(i, i % members + 1, (i % threadCount) + 1, now);
      notification.run(i, (i + 1) % members + 1, ((i + 1) % threadCount) + 1, now);
    }
    db.exec('COMMIT');
    server.listen(0,'127.0.0.1');
    await once(server,'listening'); listening = true;
    const address = server.address();
    assert(address && typeof address !== 'string' && address.address === '127.0.0.1');
    const base = 'http://127.0.0.1:' + address.port + '/api/v1';
    const totals: Record<string, { times: number[]; errors: number }> = Object.create(null);
    const failures: Record<string, number> = Object.create(null);
    const timed = async (i: number, record: boolean) => {
      const op = operations[(i * 37) % operations.length];
      const account = (i * 31) % members + 1;
      const tid = (i * 17) % threadCount + 1;
      const routes = {
        recent: '/threads?sort=recent', trending: '/threads?sort=trending', popular: '/threads?sort=popular',
        inbox: '/notifications', thread: '/threads/' + tid, search: '/threads?q=' + topics[i % topics.length],
        profile: '/profiles/fixture-capacity-' + (account % members + 1), bookmark: '/bookmarks',
      };
      const write = op === 'bookmark';
      const start = performance.now();
      let error = '';
      try {
        const r = await fetch(base + routes[op], {
          signal: AbortSignal.timeout(15_000),
          headers: { authorization: auth[account], ...(write ? { 'content-type':'application/json' } : {}) },
          ...(write ? { method: 'POST', body: JSON.stringify({target:tid,enabled:true}) } : {}),
        });
        const data = await r.json();
        if (r.status !== 200) error = 'HTTP ' + r.status;
        else if (op === 'inbox') assert.equal(data.length, 2);
        else if (op === 'thread') assert.equal(data.comments.length, 4);
        else if (write) assert.equal(data.ok, true);
        else if (op === 'profile') assert.equal(data.id, account % members + 1);
        else assert.equal(data.length, Math.min(threadCount, op === 'search' ? Math.floor(threadCount / topics.length) : 25, 25));
      } catch (cause) {
        error = cause instanceof Error ? cause.name : 'Unknown error';
      }
      if (!record) assert(!error, 'Warmup failed: ' + error);
      else {
        const entry = totals[op] ??= { times:[], errors:0 };
        entry.times.push(performance.now() - start);
        if (error) {
          entry.errors++;
          failures[error] = (failures[error] ?? 0) + 1;
        }
      }
    };
    for (let i = 0; i < operations.length; i++) await timed(i, false);
    let next = 0;
    const start = performance.now();
    await Promise.all(Array.from({length:concurrency}, async () => {
      while (next < perCohort) await timed(next++, true);
    }));
    const wall = performance.now() - start;
    const sample = Object.values(totals).flatMap(x => x.times);
    const errors = Object.values(totals).reduce((sum, x) => sum + x.errors, 0);
    console.log(JSON.stringify({ members, communities:communityCount, threads:threadCount, concurrency,
      requests:sample.length, wallMs:+wall.toFixed(1), requestsPerSec:+(sample.length * 1000 / wall).toFixed(1),
      p50Ms:percentile(sample,.5), p95Ms:percentile(sample,.95), errors, failures,
      operations:Object.fromEntries(Object.entries(totals).map(([op,x]) => [op,{n:x.times.length,p95Ms:percentile(x.times,.95),errors:x.errors}])) }));
    assert.equal(sample.length, perCohort);
    if (errors) process.exitCode = 1;
  } finally {
    if (listening) await new Promise<void>(resolve => server.close(() => resolve()));
    db.close();
  }
}

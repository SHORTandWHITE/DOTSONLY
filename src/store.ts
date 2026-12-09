import { DatabaseSync } from 'node:sqlite';
import { schema } from './schema.ts';
import { digest, issueFor, now, type Driver } from './domain.ts';
export { digest, token, now } from './domain.ts';
import { dirname } from 'node:path';
import { mkdirSync } from 'node:fs';
export function open(path = process.env.DOTSONLY_DB ?? 'data/forum.sqlite') {
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive:true, mode:0o700 });
  const db = new DatabaseSync(path);
  db.exec("PRAGMA journal_mode=WAL; PRAGMA busy_timeout=4000;");
  db.exec(schema);
  const run = (sql: string, ...args: any[]) => db.prepare(sql).run(...args);
  const one = (sql: string, ...args: any[]): any => db.prepare(sql).get(...args);
  const all = (sql: string, ...args: any[]): any[] => db.prepare(sql).all(...args);
  function tx<T>(work: () => T): T {
    db.exec('BEGIN IMMEDIATE');
    try {const x = work(); db.exec('COMMIT'); return x;} catch(e) {db.exec('ROLLBACK'); throw e;}
  }
  const audit = (event: string, target: number | null = null) => run('INSERT INTO audit(event,target,time) VALUES(?,?,?)',event,target,now());
  const issue = issueFor(run);
  return {db,run,one,all,tx,audit,issue};
}

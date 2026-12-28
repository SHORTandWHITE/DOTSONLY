import {mkdtempSync} from 'node:fs';
import {resolve} from 'node:path';
import {open} from '../src/store.ts';
import {randomBytes} from 'node:crypto';
import {createDotConnectHandler} from '../src/dot-connect-http.ts';
import assert from 'node:assert/strict';

assert.equal(process.argv.length,2);
const directory=mkdtempSync(resolve('..','release-clean-'));
const db=open(resolve(directory,'community.sqlite'));
try {
  createDotConnectHandler(db,{origin:'https://dotsonly.com',sessionKey:randomBytes(32),release:true,admissionOpen:()=>false});
  assert.equal(db.one('PRAGMA integrity_check').integrity_check,'ok');
  assert.deepEqual(db.all('PRAGMA foreign_key_check'),[]);
  for(const table of ['communities','threads'])assert.equal(db.one('SELECT COUNT(*) n FROM '+table).n,8);
  for(const table of ['replies','keys','invites','dot_connect_owners','dot_support'])assert.equal(db.one('SELECT COUNT(*) n FROM '+table).n,0);
  console.log(directory,'8 communities, 8 original topics, no imported data');
} finally {db.db.close()}

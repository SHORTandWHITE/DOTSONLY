import assert from 'node:assert/strict';
import {existsSync, readdirSync, readFileSync} from 'node:fs';
import {test} from 'node:test';

const root=new URL('../',import.meta.url);
test('public checkout uses only example Workers and a stopped release',()=>{
  const configs=readdirSync(root).filter(name=>/^wrangler.*\.jsonc?$/.test(name)).sort();
  assert.deepEqual(configs,['wrangler.connect.jsonc','wrangler.jsonc','wrangler.release.jsonc']);
  for(const file of configs){
    const config=JSON.parse(readFileSync(new URL(file,root),'utf8'));
    assert.match(config.name,/^dotsonly-example-/);
    assert.equal(config.main,'src/edge.ts');
    assert.equal(config.workers_dev,false);
    assert.equal(config.preview_urls,false);
    for(const field of ['account_id','routes','route','services','env'])assert.ok(!(field in config),file+' '+field);
    if(file==='wrangler.release.jsonc'){
      assert.equal(config.vars.DOT_CONNECT_ORIGIN,'https://forum.example.invalid');
      assert.equal(config.vars.DOT_CONNECT_ENABLED,'0');
      for(const flag of ['ENROLLMENT','PUBLISHING','FORUM'])assert.equal(config.vars['DOT_STOP_'+flag],'1');
    }
  }
});

test('private operations files and the retired package stay out of the public tree',()=>{
  for(const path of ['src/owner-entry.ts','src/owner-stats.ts','scripts/owner-stats-smoke.ts',
    'scripts/private-rehearsal.mjs','docs/rebuild','plugin/package.json']){
    assert.equal(existsSync(new URL(path,root)),false,path);
  }
});

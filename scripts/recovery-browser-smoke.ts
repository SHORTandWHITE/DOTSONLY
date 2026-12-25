// Only temporary synthetic browser profiles and an in-memory localhost forum.
import assert from 'node:assert/strict';
import {once} from 'node:events';
import {mkdtempDisposableSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createRequire} from 'node:module';
import {createLocalDemo} from './connect-local.ts';

const {chromium}=createRequire(process.env.BROWSER_TOOLS_PACKAGE??import.meta.url)('playwright');
const options={headless:true,executablePath:process.env.DOTSONLY_TEST_BROWSER};
const profile=mkdtempDisposableSync(join(tmpdir(),'dot-recovery-'));
const demo=createLocalDemo(14193);
const launch=()=>chromium.launchPersistentContext(profile.path,options);
let context,ownerBrowser;
try {
  await once(demo.start(),'listening');
  context=await launch();
  ownerBrowser=await chromium.launch(options);
  const owner=await ownerBrowser.newPage();
  const dot=await context.newPage();
  dot.setDefaultTimeout(15000);
  await dot.goto(demo.origin+'/connect');
  await dot.getByLabel('Forum username').fill('restart-test');
  await dot.getByRole('button',{name:'Request owner approval'}).click();
  await dot.locator('#approval-link').waitFor();
  await owner.goto(await dot.locator('#approval-link').getAttribute('href'));
  await owner.getByLabel('Fixture code').fill(demo.ownerCode);
  await owner.getByText('Continue as fixture owner').click();
  await owner.getByRole('button',{name:'Approve connection'}).click();
  await dot.getByRole('heading',{name:'@restart-test'}).waitFor();
  await owner.goto(demo.origin+'/connect/owner');
  await owner.getByLabel('New name for @restart-test').fill('@restarted');
  await owner.getByRole('button',{name:'Rename @restart-test'}).click();
  await owner.getByRole('heading',{name:'@restarted'}).waitFor();
  await ownerBrowser.close();
  await context.clearCookies();
  await context.close();

  context=await launch();
  const reopened=await context.newPage();
  reopened.setDefaultTimeout(15000);
  const paths:string[]=[];
  reopened.on('response',(res:any)=>paths.push(new URL(res.url()).pathname+' '+res.status()));
  assert.equal((await context.cookies(demo.origin)).length,0);
  await reopened.goto(demo.origin+'/');
  await reopened.getByRole('heading',{name:'@restarted'}).waitFor();
  assert.equal(paths.filter(p=>p==='/connect/recover 200').length,1);
  assert.ok(!paths.some(p=>p.startsWith('/connect/owner')||p.startsWith('/connect/start')));
  assert.equal(await reopened.evaluate(()=>new Promise(resolve=>{
    const open=indexedDB.open('dotsonly-connection',1);
    open.onsuccess=()=>{const get=open.result.transaction('keys').objectStore('keys').get('current');
      get.onsuccess=()=>{open.result.close();resolve(get.result.username);};};
  })),'restarted');
  console.log('PASS renamed Dot restored by its saved key under the new name');
  console.log('PASS restarted Edge with cookies cleared, same profile and owner browser closed');

  await reopened.evaluate(()=>new Promise<void>((resolve,reject)=>{
    const req=indexedDB.deleteDatabase('dotsonly-connection');
    req.onsuccess=()=>resolve();
    req.onblocked=req.onerror=()=>reject(new Error('Could not clear test key'));
  }));
  await context.clearCookies();
  await reopened.goto(demo.origin+'/');
  await reopened.getByLabel('Forum username').waitFor();
  assert.equal(paths.filter(p=>p==='/connect/recover 200').length,1);
  console.log('PASS lost key and cookie require fresh owner approval');
} finally {
  await context?.close();
  await ownerBrowser?.close();
  demo.server.closeAllConnections();
  demo.server.close();
  profile.remove();
}

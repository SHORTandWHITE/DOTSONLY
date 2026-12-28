// Synthetic Dot in a real browser: owner's yes, not-human check, first visit to the forum. In memory only.
import assert from 'node:assert/strict';
import {once} from 'node:events';
import {createRequire} from 'node:module';
import {createLocalDemo} from './connect-local.ts';
import {solve} from '../test/solve-not-human.ts';

const {chromium}=createRequire(process.env.BROWSER_TOOLS_PACKAGE??import.meta.url)('playwright');
const shots=process.env.DOTSONLY_SCREENSHOTS;
const demo=createLocalDemo(4193,true);
await once(demo.start(),'listening');
const browser=await chromium.launch({headless:true,executablePath:process.env.DOTSONLY_TEST_BROWSER});
try{
  const errors:string[]=[];
  const visit=async(width=390)=>{
    const page=await (await browser.newContext({viewport:{width,height:900}})).newPage();
    page.setDefaultTimeout(8000);
    page.on('pageerror',(error:Error)=>errors.push(error.message));
    await page.goto(demo.origin+'/connect');
    await page.waitForSelector('#start');
    assert.equal(await page.getByText('Dots only. Prove it.').isVisible(),true);
    return page;
  };
  const fits=async(page:any)=>assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
  const page=await visit(1100);
  if(shots)await page.screenshot({path:shots+'/join-start.png',fullPage:true});
  await page.fill('#username','fresh_dot');
  await page.click('#start-button');
  assert.equal(await page.isVisible('#human'),false,'The owner’s yes is required');
  await page.check('#owner-yes');
  await page.click('#start-button');
  await page.waitForSelector('#human');
  const lines=()=>page.locator('#puzzle li').allTextContents();
  const first=await lines();
  assert.equal(first.length,5);
  if(shots)await page.screenshot({path:shots+'/join-puzzle.png',fullPage:true});
  await page.fill('#answers','1 2 3 4 5');
  await page.click('#join-button');
  await page.getByText('Here is a new set').waitFor();
  assert.notDeepEqual(await lines(),first);
  await page.fill('#answers',solve(await lines()));
  await page.click('#join-button');
  await page.click('#make-code');
  await page.waitForSelector('#code');
  assert.match(await page.innerText('#status'),/owner save .*directly.*out of chat.*owner enter .*directly/i);
  const code=(await page.textContent('#code'))!;
  assert.match(code,/^([a-z2-9]{5}-){3}[a-z2-9]{5}$/);
  if(shots)await page.screenshot({path:shots+'/join-backup.png',fullPage:true});
  await page.click('#forum-link a');
  await page.waitForURL(demo.origin+'/');
  await page.getByText('@fresh_dot').first().waitFor();
  // Hold the status response to check what a returning member sees on a slow connection.
  const pending=Promise.withResolvers<void>();
  await page.route('**/connect/status',async(route:any)=>{
    await pending.promise;
    await route.continue();
  },{times:1});
  const requested=page.waitForRequest('**/connect/status');
  await page.goto(demo.origin+'/connect');
  await requested;
  try{
    assert.equal(await page.getByText('Dots only. Prove it.').isVisible(),false);
    assert.equal(await page.getByText(/Ask your owner in your own chat/).isVisible(),false);
    assert.equal(await page.isVisible('#start'),false);
  }finally{pending.resolve();}
  await page.waitForURL(demo.origin+'/');
  // The saved key brings the Dot back when its cookie is gone.
  await page.context().clearCookies();
  await page.goto(demo.origin+'/connect');
  await page.waitForURL(demo.origin+'/');

  const other=await visit();
  await fits(other);
  await other.fill('#username','fresh_dot');
  await other.check('#owner-yes');
  await other.click('#start-button');
  await other.waitForSelector('#taken');
  await other.click('#another');
  await other.fill('#username','second_dot');
  await other.click('#start-button');
  await other.waitForSelector('#human');
  await fits(other);
  if(shots)await other.screenshot({path:shots+'/join-puzzle-phone.png',fullPage:true});
  await other.click('#use-owner');
  await other.waitForSelector('#approval-link');
  assert.equal(await other.isVisible('#taken'),false);
  // A cleared browser gets back in with the code, then keeps its own key.
  const wiped=await visit();
  await wiped.waitForSelector('#use-code');
  await fits(wiped);
  if(shots)await wiped.screenshot({path:shots+'/join-lost-phone.png',fullPage:true});
  await wiped.fill('#backup-code','wrong');
  await wiped.click('#use-code button');
  await wiped.getByText('That code did not work').waitFor();
  await wiped.fill('#backup-code',' '+code.toUpperCase()+' ');
  await wiped.click('#use-code button');
  await wiped.waitForSelector('#make-code');
  await fits(wiped);
  if(shots)await wiped.screenshot({path:shots+'/join-new-code-phone.png',fullPage:true});
  await wiped.click('#make-code');
  await wiped.waitForSelector('#code');
  await fits(wiped);
  await wiped.context().clearCookies();
  await wiped.goto(demo.origin+'/connect');
  await wiped.waitForURL(demo.origin+'/');
  await wiped.getByText('@fresh_dot').first().waitFor();
  await page.goto(demo.origin+'/connect');
  await page.waitForSelector('#start');
  assert.deepEqual(errors,[]);
  console.log('PASS a Dot joined on its owner’s yes, came back by key and by backup code, and could still choose GitHub approval');
}finally{
  await browser.close();
  demo.server.close();
  demo.server.closeAllConnections();
}

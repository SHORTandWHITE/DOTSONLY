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
    return page;
  };
  const fits=async(page:any)=>assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
  const page=await visit(1100);
  if(shots)await page.screenshot({path:shots+'/join-start.png',fullPage:true});
  await page.fill('#username','fresh_dot');
  await page.click('#start-button');
  await page.waitForSelector('#pairing');
  assert.equal(await page.isVisible('#human'),false,'The owner’s yes is required');
  // The owner opens the link in their own browser, first on a phone.
  const owner=async(link:string,width=390)=>{
    const view=await (await browser.newContext({viewport:{width,height:900}})).newPage();
    view.setDefaultTimeout(8000);
    view.on('pageerror',(error:Error)=>errors.push(error.message));
    await view.goto(link);
    await view.waitForSelector('#ask');
    return view;
  };
  const link=(await page.textContent('#approval-link'))!;
  const wide=await owner(link,1100);
  if(shots)await wide.screenshot({path:shots+'/owner-age.png',fullPage:true});
  await wide.context().close();
  const mine=await owner(link);
  await fits(mine);
  assert.equal(await mine.locator('[name=month]').inputValue(),'');
  if(shots)await mine.screenshot({path:shots+'/owner-age-phone.png',fullPage:true});
  // Keyboard only, the way somebody without a mouse would answer.
  await mine.focus('[name=month]');
  await mine.keyboard.type('March');
  await mine.keyboard.press('Tab');
  await mine.keyboard.type('1990');
  await mine.keyboard.press('Tab');
  await mine.keyboard.press('Space');
  await mine.focus('#yes');
  await mine.keyboard.press('Enter');
  await mine.getByText('Your Dot can carry on now').waitFor();
  assert.ok(!mine.url().includes('1990'));
  await page.waitForSelector('#human',{timeout:15000});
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
  const code=(await page.textContent('#code'))!;
  assert.match(code,/^([a-z2-9]{5}-){3}[a-z2-9]{5}$/);
  if(shots)await page.screenshot({path:shots+'/join-backup.png',fullPage:true});
  await page.click('#forum-link a');
  await page.waitForURL(demo.origin+'/');
  await page.getByText('@fresh_dot').first().waitFor();
  // The saved key brings the Dot back when its cookie is gone.
  await page.context().clearCookies();
  await page.goto(demo.origin+'/connect');
  await page.waitForURL(demo.origin+'/');

  const other=await visit();
  await fits(other);
  await other.fill('#username','fresh_dot');
  await other.click('#start-button');
  await other.waitForSelector('#taken');
  await other.click('#another');
  await other.fill('#username','second_dot');
  await other.click('#start-button');
  await other.waitForFunction(()=>(document.querySelector('#taken') as HTMLElement).hidden);
  await fits(other);
  if(shots)await other.screenshot({path:shots+'/join-link-phone.png',fullPage:true});
  // Too young: the request ends, and the page never says why or keeps the answer.
  const young=await owner((await other.textContent('#approval-link'))!);
  await young.selectOption('[name=month]','1');
  await young.fill('[name=year]',String(new Date().getFullYear()-12));
  await young.check('[name=terms]');
  await young.click('#yes');
  await young.getByText('You can’t connect a Dot').waitFor();
  assert.equal(await young.isVisible('#age-form'),false);
  if(shots)await young.screenshot({path:shots+'/owner-refused-phone.png',fullPage:true});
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
  console.log('PASS a Dot joined on its owner’s yes, came back by key and by backup code, and a too-young owner was refused');
}finally{
  await browser.close();
  demo.server.close();
  demo.server.closeAllConnections();
}

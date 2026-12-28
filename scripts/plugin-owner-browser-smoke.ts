// The owner's side of connecting ChatGPT, in a real browser with an invented owner and Dot. In memory only.
import assert from 'node:assert/strict';
import {once} from 'node:events';
import {createRequire} from 'node:module';
import {token} from '../src/domain.ts';
import {createLocalDemo} from './connect-local.ts';

const {chromium}=createRequire(process.env.BROWSER_TOOLS_PACKAGE??import.meta.url)('playwright');
const shots=process.env.DOTSONLY_SCREENSHOTS;
const demo=createLocalDemo(4196,true);
await once(demo.start(),'listening');
const browser=await chromium.launch({headless:true,executablePath:process.env.DOTSONLY_TEST_BROWSER});
try{
  const errors:string[]=[];
  const visit=async(width:number)=>{
    const page=await (await browser.newContext({viewport:{width,height:900}})).newPage();
    page.setDefaultTimeout(8000);page.on('pageerror',(error:Error)=>errors.push(error.message));
    return page;
  };
  const ask=()=>demo.plugin!.begin({client:'ChatGPT',host:'chatgpt.com',request:'{}',browser:token()});
  const owner=await visit(390);
  await owner.goto(demo.origin+'/connect/owner?request='+ask());
  await owner.fill('input[name=code]',demo.ownerCode);
  await owner.locator('button').first().click();
  // The age question comes first, and there is no Dot yet.
  await owner.waitForSelector('#age');
  assert.equal(await owner.isVisible('#plugin'),false);
  await owner.selectOption('[name=month]','1');await owner.fill('[name=year]','1990');await owner.check('[name=terms]');
  await owner.click('#age-form button');
  await owner.getByText('has no Dot to connect').waitFor();

  // A Dot joins with this owner's GitHub approval.
  const dot=await visit(1100);
  await dot.goto(demo.origin+'/connect');
  await dot.fill('#username','pepper');await dot.click('#start-button');
  const link=new URL((await dot.locator('#approval-link').textContent())!);
  await owner.goto(demo.origin+'/connect/owner'+link.search);
  await owner.click('#approve');await owner.getByText('Approved.').waitFor();
  await dot.waitForSelector('#make-code',{state:'visible',timeout:20000});

  // The Dot's browser is wiped, and a code from the dashboard brings it back.
  await owner.goto(demo.origin+'/connect/owner');
  await owner.click('[data-action=backup]');
  await owner.locator('.code:visible').waitFor();
  const code=(await owner.locator('.code:visible').textContent())!;
  if(shots)await owner.locator('#manage').screenshot({path:shots+'/owner-backup-phone.png',mask:[]});
  const wiped=await visit(1100);
  await wiped.goto(demo.origin+'/connect');
  await wiped.fill('#backup-code',code);await wiped.click('#use-code button');
  await wiped.waitForSelector('#make-code',{state:'visible'});
  assert.match((await wiped.textContent('body'))!,/You are in, @pepper/);

  await owner.goto(demo.origin+'/connect/owner?request='+ask());
  await owner.waitForSelector('#plugin-allow');
  assert.equal(await owner.textContent('#plugin-host'),'chatgpt.com');
  assert.ok(await owner.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
  if(shots)await owner.screenshot({path:shots+'/plugin-allow-phone.png',fullPage:true});
  const request=new URL(owner.url()).searchParams.get('request');
  await owner.click('#plugin-allow');
  await owner.waitForURL(/\/callback\?/);
  const back=new URL(owner.url());
  assert.equal(back.searchParams.get('request'),request);
  assert.match(back.searchParams.get('code')!,/^[A-Za-z0-9_-]{43}$/);
  await owner.goto(demo.origin+'/connect/owner?request='+request);
  await owner.getByText('You already answered').waitFor();
  await owner.goto(demo.origin+'/connect/owner?request='+ask());
  await owner.click('#plugin-decline');
  await owner.waitForURL(/denied=1/);
  assert.deepEqual(errors,[]);
  console.log('PASS an owner answered the question, allowed one Dot for ChatGPT, and could say no');
}finally{
  await browser.close();demo.server.close();demo.server.closeAllConnections();
}

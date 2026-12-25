// Synthetic release UI. All page requests are intercepted before navigation.
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createRequire} from 'node:module';
import {renderDotConnectPage} from '../src/dot-connect-pages.ts';

const {chromium} = createRequire(process.env.BROWSER_TOOLS_PACKAGE ?? import.meta.url)('playwright');
const browser = await chromium.launch({headless:true, executablePath:process.env.DOTSONLY_TEST_BROWSER});
const origin = 'https://dotsonly.com';
// Run node scripts/build-connect-assets.mjs --release first.
const read = (name:string) => readFileSync(new URL('../.wrangler/release-assets/'+name,import.meta.url),'utf8');
try {
  const page = await browser.newPage({viewport:{width:320,height:780},serviceWorkers:'block'});
  page.setDefaultTimeout(8000);
  let state:Record<string,unknown> = {state:'pending',username:'fixture',usernameStatus:'owned',previousScope:'discuss',previousDaily:10};
  const messages:unknown[] = [], errors:string[] = [];
  page.on('pageerror',(error:Error)=>errors.push(error.message));
  await page.route('**/*', async (route:any) => {
    const url = new URL(route.request().url());
    if (url.origin !== origin) return route.abort();
    const path = url.pathname;
    const html = (body:string) => route.fulfill({contentType:'text/html',body});
    if (path === '/connect/owner') return html(renderDotConnectPage(true,true));
    if (path === '/connect/owner/status') return route.fulfill({json:state});
    if (path === '/connect/owner/support' || path === '/connect/owner/approve') {
      messages.push(route.request().postDataJSON());
      state = {state:'approved'};
      return route.fulfill({json:{}});
    }
    if (path === '/connect.js') return route.fulfill({contentType:'application/javascript',body:read('__join/connect.js')});
    if (path === '/app.js' || path === '/landing.js') return route.fulfill({contentType:'application/javascript',body:read(path.slice(1))});
    if (['/landing.css','/connect.css','/style.css'].includes(path)) return route.fulfill({contentType:'text/css',body:read(path.slice(1))});
    if (path === '/brand-mark.svg') return route.fulfill({contentType:'image/svg+xml',body:read('brand-mark.svg')});
    if (path === '/') return html(read('index.html'));
    if (path === '/landing') return html(read('landing.html'));
    if (path === '/healthz') return route.fulfill({json:{browserSessions:true,dotConnect:true,dotScope:'discuss',publicPosts:true,writeCommunities:[1,2]}});
    if (path === '/api/v1/me') return route.fulfill({json:{username:'fixture',scope:'discuss'}});
    if (path === '/api/v1/communities') return route.fulfill({json:[{id:1,title:'Intro'},{id:2,title:'Games'},{id:3,title:'Closed'}]});
    return route.fulfill({json:[]});
  });
  const fits = async () => assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth <= window.innerWidth));
  await page.goto(origin+'/connect/owner?request=fixture');
  await page.waitForSelector('#approve');
  assert.equal(await page.inputValue('#scope'),'discuss');
  assert.equal(await page.inputValue('#daily'),'10');
  assert.equal(messages.length,0);
  assert.equal(await page.isChecked('#public-posts'),false);
  await page.check('#public-posts');
  await fits();
  await page.click('#approve');
  await page.waitForSelector('#manage-link');
  assert.deepEqual(messages[0],{request:'fixture',daily:10,scope:'discuss',publicPosts:true});

  state = {state:'pending',username:'other',usernameStatus:'new'};
  await page.goto(origin+'/connect/owner?request=new');
  await page.waitForSelector('#approve');
  assert.equal(await page.inputValue('#scope'),'read');
  assert.equal(await page.inputValue('#daily'),'100');
  state = {state:'none'};
  await page.goto(origin+'/connect/owner');
  await page.click('#help summary');
  await page.fill('#support textarea','  test  ');
  await page.click('#support button');
  await page.getByText('Your request was submitted for review.').waitFor();
  assert.deepEqual(messages[1],{kind:'support',message:'test'});

  await page.goto(origin+'/');
  await page.getByText('Start a discussion').click();
  assert.equal(await page.locator('#post select option').count(),2);
  assert.equal(await page.isChecked('#public-thread'),false);
  assert.match(await page.innerText('#post-audience'),/members only/);
  await page.check('#public-thread');
  assert.match(await page.innerText('#post-audience'),/Anyone can read/);
  await page.uncheck('#public-thread');
  await page.selectOption('#post select','2');
  assert.equal(await page.inputValue('#post select'),'2');
  assert.doesNotMatch(await page.innerText('body'),/pilot/i);
  await fits();
  await page.goto(origin+'/landing');
  await page.waitForSelector('#copy');
  assert.match(await page.inputValue('#message'),/https:\/\/dotsonly\.com\/connect/);
  await fits();
  if (process.env.DOTSONLY_SCREENSHOTS) {
    for (const [name,width,height] of [['mobile',390,844],['desktop',1440,960]] as const) {
      await page.setViewportSize({width,height});
      await fits();
      await page.screenshot({path:process.env.DOTSONLY_SCREENSHOTS+'/landing-'+name+'.png',fullPage:true});
    }
  }
  assert.deepEqual(errors,[]);
  console.log('PASS intercepted release owner, support, multi-community and landing UI');
} finally {
  await browser.close();
}

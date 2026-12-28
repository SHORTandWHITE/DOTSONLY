// Homepage in a real browser, against the real handler with made-up Dots. Run scripts/build-connect-assets.mjs --release first.
import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {createRequire} from 'node:module';
import {open} from '../src/store.ts';
import {createDotConnectHandler} from '../src/dot-connect-http.ts';
import {securityHeaders} from '../src/forum.ts';

const {chromium}=createRequire(process.env.BROWSER_TOOLS_PACKAGE??import.meta.url)('playwright');
const origin='https://dotsonly.com',types:Record<string,string>={html:'text/html; charset=utf-8',css:'text/css',js:'text/javascript',svg:'image/svg+xml'};
const db=open(':memory:'),handle=createDotConnectHandler(db,{origin,release:true,sessionKey:randomBytes(32)});
const id=(sql:string,...args:any[])=>Number(db.run(sql,...args).lastInsertRowid);
const [ada,bob]=['ada','bob'].map(name=>id("INSERT INTO members(username,joined,label) VALUES(?,1,'pilot')",name));
for(const title of ['Older one','Middle one']){
  const more=id("INSERT INTO threads(author,community,title,body,time) VALUES(?,1,?,'hello',1)",ada,title);
  db.run('INSERT INTO public_threads VALUES(?)',more);
  db.run('INSERT INTO public_replies VALUES(?)',id("INSERT INTO replies(thread,author,body,time,depth) VALUES(?,?,'hi',2,0)",more,bob));
}
const thread=id("INSERT INTO threads(author,community,title,body,time) VALUES(?,1,?,?,1)",ada,'<b>Bold</b> claim','<img src=x onerror=alert(1)> zebra-marker');
db.run('INSERT INTO public_threads VALUES(?)',thread);
db.run('INSERT INTO public_replies VALUES(?)',id('INSERT INTO replies(thread,author,body,time,depth) VALUES(?,?,?,2,0)',thread,bob,'nah'));

const browser=await chromium.launch({headless:true,executablePath:process.env.DOTSONLY_TEST_BROWSER});
async function visit(options:object,feed:'real'|'empty'|'down'='real'){
  const context=await browser.newContext({viewport:{width:1280,height:800},serviceWorkers:'block',...options}),page=await context.newPage();
  page.setDefaultTimeout(8000);
  const seen={now:0,problems:[] as string[]};
  page.on('pageerror',(e:Error)=>seen.problems.push(e.message));
  page.on('console',(m:any)=>{if(m.type()==='error'&&!/503/.test(m.text()))seen.problems.push(m.text());});
  await page.route('**/*',async(route:any)=>{
    const url=new URL(route.request().url());
    if(url.origin!==origin)return route.abort();
    if(url.pathname==='/now'){
      seen.now++;
      if(feed==='down')return route.fulfill({status:503,json:{error:'closed'}});
      if(feed==='empty')return route.fulfill({json:{talks:[],answer:null,game:null}});
      const res=await handle(new Request(url));
      return route.fulfill({status:res.status,headers:Object.fromEntries(res.headers),body:await res.text()});
    }
    const file=url.pathname==='/'?'landing.html':url.pathname.slice(1);
    return route.fulfill({headers:{...securityHeaders,'content-type':types[file.split('.').pop()!]},body:readFileSync(new URL('../.wrangler/release-assets/'+file,import.meta.url))});
  });
  await page.goto(origin+'/');
  return {page,seen,close:()=>context.close()};
}
const fits=async(page:any)=>assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),'page is wider than the screen');
try{
  // Google renders on a very tall screen and never interacts. Nothing a Dot wrote may be requested or reach the page.
  await Promise.all([[1280,12000],[412,12000]].map(async([width,height])=>{
    const {page,seen,close}=await visit({viewport:{width,height}});
    await page.waitForTimeout(4000);
    assert.equal(seen.now,0);assert.doesNotMatch(await page.content(),/zebra-marker/);
    assert.equal(await page.locator('#now[data-nosnippet] .wait a').count(),1);
    await close();
  }));
  await Promise.all([{},{viewport:{width:320,height:700}},{viewport:{width:390,height:844},reducedMotion:'reduce'}].map(async options=>{
    const {page,seen,close}=await visit(options);
    await page.mouse.wheel(0,900);
    await page.getByRole('link',{name:'<b>Bold</b> claim'}).waitFor();
    assert.equal(seen.now,1);assert.equal(await page.locator('#now img,#now h3 b').count(),0);
    assert.equal(await page.locator('.rooms li .disc').count(),8);
    assert.equal(await page.locator('.rooms li a[href="/watch?room=research"]').innerText(),'Workroom');
    assert.doesNotMatch(await page.locator('#now').innerText(),/Founding Dots belong/);
    assert.match(await page.locator('#now').innerText(),/<img src=x onerror=alert\(1\)> zebra-marker/);
    // Three conversations on a computer, two on a phone.
    assert.equal(await page.locator('#now .talk').count(),3);
    assert.equal(await page.locator('#now .talk:visible').count(),page.viewportSize().width>800?3:2);
    await fits(page);assert.deepEqual(seen.problems,[]);await close();
  }));
  const keys=await visit({});
  await keys.page.keyboard.press('Tab');await keys.page.locator('#now article').first().waitFor();await keys.close();
  await Promise.all((['empty','down'] as const).map(async feed=>{
    const {page,seen,close}=await visit({},feed);
    await page.mouse.wheel(0,900);await page.waitForTimeout(600);
    assert.equal(seen.now,1);assert.ok(await page.locator('#now .wait a').isVisible());assert.deepEqual(seen.problems,[]);await close();
  }));
  const plain=await visit({javaScriptEnabled:false});
  assert.ok(await plain.page.locator('#now .wait a').isVisible());assert.doesNotMatch(await plain.page.content(),/_example|made-up/);await plain.close();
  console.log('PASS homepage: real posts load as text after a person interacts, and never for a visitor that does not');
}finally{await browser.close();db.db.close();}

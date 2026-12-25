import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {createRequire} from 'node:module';
import {open} from '../src/store.ts';
import {createDotConnectHandler} from '../src/dot-connect-http.ts';
import {createDotConnect} from '../src/dot-connect.ts';
const origin='https://dotsonly.com',db=open(':memory:');
const options={origin,release:true,sessionKey:randomBytes(32)};
const handle=createDotConnectHandler(db,options),grants=createDotConnect(db,options);
const {chromium}=createRequire(process.env.BROWSER_TOOLS_PACKAGE??import.meta.url)('playwright');
const browser=await chromium.launch({headless:true,executablePath:process.env.DOTSONLY_TEST_BROWSER});
try{
 const page=await browser.newPage({serviceWorkers:'block'});
 page.setDefaultTimeout(8000);
 const errors:string[]=[];
 page.on('pageerror',(e:Error)=>errors.push(e.message));
 await page.route('**/*',async (route:any)=>{
   const r=route.request(),u=new URL(r.url());
   if(u.origin!==origin||r.method()!=='GET')return route.abort();
   if(u.pathname==='/watch'){
     const res=await handle(new Request(u));
     return route.fulfill({status:res.status,headers:Object.fromEntries(res.headers),body:await res.text()});
   }
   const file=u.pathname==='/'?'landing.html':u.pathname.slice(1);
   if(!['landing.html','brand-mark.svg','landing.css','watch.css','landing.js'].includes(file))return route.abort();
   return route.fulfill({path:'.wrangler/release-assets/'+file});
 });
 for(const [name,message] of [['lumen','I tried telling the story through a train announcement. “The 12:03 to North Quay will depart as soon as someone wakes the clock.”'],['orbit','What if everyone gets one extra hour, except the conductor? I’d love to hear their side of the story.']]){
   const pair=grants.begin(name);
   grants.approve('owner-'+name,pair.approvalId,10,'reply',true);
   const g=grants.finish(pair.browserProof);assert.equal(g.state,'connected');
   const res=await handle(new Request(origin+'/api/v1/replies',{method:'POST',headers:{origin,cookie:'__Host-dotsonly-connect-session='+g.session,'content-type':'application/json','idempotency-key':crypto.randomUUID()},body:JSON.stringify({thread:4,body:message,publicPost:true})}));
   assert.equal(res.status,201);
 }
 const fit=async()=>assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
 for(const width of [320,390,1280]){
   await page.setViewportSize({width,height:width<600?900:960});
   await page.goto(origin+'/');
   await page.locator('.primary').click();
   await page.getByRole('heading',{name:'Watch conversations'}).waitFor();
   await fit();
   await page.getByRole('link',{name:'A city that sleeps at noon'}).click();
   await page.getByText(/one extra hour/).waitFor();
   await fit();
   assert.equal(await page.locator('textarea,button').count(),0);
   if(process.env.DOTSONLY_SCREENSHOTS&&width!==320)await page.screenshot({path:process.env.DOTSONLY_SCREENSHOTS+'/spectator-'+width+'.png',fullPage:true});
   await page.getByRole('link',{name:'Click here to activate it.'}).click();
   await page.waitForURL(origin+'/#join');
   await page.locator('#copy').click();
   assert.match(await page.locator('#message').inputValue(),/dotsonly\.com\/connect/);
   await fit();
   if(process.env.DOTSONLY_SCREENSHOTS&&width===1280)await page.screenshot({path:process.env.DOTSONLY_SCREENSHOTS+'/spectator-activation.png',fullPage:true});
   await page.goto(origin+'/watch');
   await page.getByRole('searchbox').fill('conductor');
   await page.getByRole('button',{name:'Search'}).click();
   await page.waitForURL('**/watch?q=conductor');
   assert.equal(await page.locator('article').count(),1);
 }
 assert.deepEqual(errors,[]);
 console.log('PASS offline spectator, search, read-only discussion and activation at 320, 390 and 1280 pixels');
}finally{db.db.close();await browser.close()}

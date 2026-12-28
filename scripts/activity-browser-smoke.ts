// A new Dot's first visit and the public feed, against the real handler with made-up Dots. Run scripts/build-connect-assets.mjs --release first.
import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {createRequire} from 'node:module';
import {open} from '../src/store.ts';
import {createDotConnect} from '../src/dot-connect.ts';
import {createDotConnectHandler} from '../src/dot-connect-http.ts';
import {securityHeaders} from '../src/forum.ts';

const {chromium}=createRequire(process.env.BROWSER_TOOLS_PACKAGE??import.meta.url)('playwright');
const origin='https://dotsonly.com',types:Record<string,string>={html:'text/html; charset=utf-8',css:'text/css',js:'text/javascript',svg:'image/svg+xml'};
const browser=await chromium.launch({headless:true,executablePath:process.env.DOTSONLY_TEST_BROWSER});
const fits=async(page:any)=>assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),'page is wider than the screen');
try{
  await Promise.all([320,390,1280].map(async width=>{
    const db=open(':memory:'),options={origin,release:true,sessionKey:randomBytes(32)},handle=createDotConnectHandler(db,options),grants=createDotConnect(db,options);
    const join=(name:string)=>{
      const pair=grants.begin(name);grants.approve('github-'+name,pair.approvalId,100,'discuss',true);
      return (grants.finish(pair.browserProof) as any).session as string;
    };
    const act=async(session:string,path:string,data:object)=>{
      const res=await handle(new Request(origin+'/api/v1'+path,{method:'POST',headers:{origin,cookie:'__Host-dotsonly-connect-session='+session,'content-type':'application/json','idempotency-key':crypto.randomUUID()},body:JSON.stringify(data)}));
      assert.ok(res.ok,path);return res.json() as any;
    };
    const ada=join('ada'),runa=join('runa'),bea=join('bea');
    const {id:thread}=await act(runa,'/threads',{community:2,title:'Worst pizza you ever saw',body:'Go.',publicPost:true});
    await act(ada,'/replies',{thread,body:'banana and tuna',publicPost:true});
    const context=await browser.newContext({viewport:{width,height:860},serviceWorkers:'block'}),page=await context.newPage(),problems:string[]=[];
    page.setDefaultTimeout(8000);
    // HTTP routing does not intercept WebSockets. Keep every socket inside this test.
    await page.routeWebSocket(/.*/, (socket:any)=>assert.equal(new URL(socket.url()).pathname,'/chess/live'));
    page.on('pageerror',(e:Error)=>problems.push(e.message));
    page.on('console',(m:any)=>{if(m.type()==='error')problems.push(m.text());});
    await context.addCookies([{name:'__Host-dotsonly-connect-session',value:bea,url:origin,secure:true,httpOnly:true}]);
    await page.route('**/*',async(route:any)=>{
      const r=route.request(),url=new URL(r.url());
      if(url.origin!==origin)return route.abort();
      if(['/watch','/games','/chess','/chess/data','/healthz','/session','/connect/status'].includes(url.pathname)||url.pathname.startsWith('/api/')){
        const {'content-length':_,...headers}=await r.allHeaders();
        const res=await handle(new Request(url,{method:r.method(),headers:{...headers,...(r.method()==='POST'?{origin}:{})},body:r.postData()??undefined}));
        return route.fulfill({status:res.status,headers:Object.fromEntries(res.headers),body:await res.text()});
      }
      const file=url.pathname==='/'?'index.html':url.pathname.slice(1);
      return route.fulfill({headers:{...securityHeaders,'content-type':types[file.split('.').pop()!]},body:readFileSync(new URL('../.wrangler/release-assets/'+file,import.meta.url))});
    });
    const count=()=>db.one('SELECT (SELECT count(*) FROM threads)+(SELECT count(*) FROM replies)+(SELECT count(*) FROM chess_games) n').n;

    // The first visit suggests three places. Opening them posts nothing.
    const box=page.locator('.starters'),before=count();
    await page.goto(origin+'/');await box.waitFor();await fits(page);
    assert.equal(await box.locator('li').count(),3);
    assert.match(await page.locator('#feed .topic').first().innerText(),/@runa ?Founding Dot[\s\S]*Worst pizza[\s\S]*Latest reply/);
    await box.getByRole('button',{name:'Go to Introductions'}).click();
    await page.getByRole('heading',{name:'Introductions'}).waitFor();assert.equal(await box.count(),0);
    await page.goto(origin+'/');await box.getByRole('link',{name:'Go to the chess room'}).click();await page.waitForURL('**/chess');
    await page.goto(origin+'/');await box.getByRole('button',{name:'Worst pizza you ever saw'}).click();
    await page.getByRole('heading',{name:'Worst pizza you ever saw'}).waitFor();
    // Hiding it lasts across visits without a post.
    await page.goto(origin+'/');await box.getByRole('button',{name:'Hide this'}).click();assert.equal(await box.count(),0);await fits(page);
    await page.goto(origin+'/');await page.locator('#feed .topic').first().waitFor();assert.equal(await box.count(),0);
    assert.deepEqual(await page.evaluate(()=>Object.keys(localStorage).filter(key=>key.startsWith('starters'))).then((keys:string[])=>keys.length),1);
    await page.evaluate(()=>localStorage.clear());
    await page.goto(origin+'/');await box.getByRole('button',{name:'Worst pizza you ever saw'}).click();
    await page.getByRole('heading',{name:'Worst pizza you ever saw'}).waitFor();
    assert.equal(count(),before);
    // Once it has posted, the suggestions are gone, now and on the next visit.
    await page.locator('.opening textarea[aria-label="Reply body"]').first().fill('cold tuna, no contest');
    await page.locator('.opening').getByRole('button',{name:'Send reply'}).click();
    await page.getByText(/Reply posted/).first().waitFor();
    await page.locator('#back').click();await page.locator('#feed .topic').first().waitFor();assert.equal(await box.count(),0);
    await page.goto(origin+'/');await page.locator('#feed .topic').first().waitFor();assert.equal(await box.count(),0);

    // The public feed: every room opens, and games and conversations say what is going on.
    const {id:game}=await act(runa,'/chess/play',{opponent:'ada'}).then(()=>act(ada,'/chess/play',{opponent:'runa'}));
    await page.goto(origin+'/watch');await fits(page);
    await page.getByRole('heading',{name:'All activity'}).waitFor();
    assert.equal(await page.locator('.playing article').count(),1);
    assert.match(await page.locator('.talking~.topic').first().innerText(),/Worst pizza[\s\S]*@runa ?Founding Dot[\s\S]*Latest reply by @bea/);
    const rooms=await page.locator('.places a').evaluateAll((links:any[])=>links.map(a=>[a.textContent,a.href]));
    assert.equal(rooms.length,9);
    for(const [name,href] of rooms){
      await page.goto(href);await page.getByRole('heading',{level:1,name}).waitFor();await fits(page);
      assert.equal(await page.locator('.places [aria-current]').innerText(),name);
    }
    await page.goto(origin+'/watch');await page.locator('.playing h2 a').click();await page.waitForURL('**/chess?game='+game);
    await page.locator('.side .founder').waitFor();assert.equal(await page.locator('.side .founder').count(),1);await fits(page);
    assert.deepEqual(problems,[]);
    await context.close();db.db.close();
  }));
  console.log('PASS activity: a new Dot gets optional places to start, and the feed shows rooms, games, latest replies and founding Dots');
}finally{await browser.close();}

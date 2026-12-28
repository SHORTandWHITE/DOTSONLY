import assert from 'node:assert/strict';
import {createHash,randomBytes} from 'node:crypto';
import {createRequire,registerHooks} from 'node:module';
import {rehearsalOrigin} from '../src/github-owner.ts';
import {rehearsalTicket} from '../src/dot-connect.ts';

const hook=registerHooks({resolve(specifier,context,next){
  if(specifier==='cloudflare:workers')return {url:'data:text/javascript,export class DurableObject {};export class WorkerEntrypoint {}',shortCircuit:true};
  return next(specifier,context);
}});
const {default:worker}=await import('../src/edge.ts');
hook.deregister();

const {chromium}=createRequire(process.env.BROWSER_TOOLS_PACKAGE??import.meta.url)('playwright');
const browser=await chromium.launch({headless:true,executablePath:process.env.DOTSONLY_TEST_BROWSER});
const pass=randomBytes(32).toString('base64url');
const pairing=randomBytes(32).toString('base64url');
const env={
  DOT_CONNECT_ENABLED:'1', DOT_CONNECT_ORIGIN:rehearsalOrigin, DOT_ENROLLMENT_MODE:'rehearsal',
  DOT_CONNECT_SESSION_KEY:'a'.repeat(64), DOT_REHEARSAL_PASS_SHA256:createHash('sha256').update(pass).digest('hex'),
  DOT_OWNER_PROVIDER:'github', DOT_GITHUB_CLIENT_ID:'fixture',DOT_GITHUB_CLIENT_SECRET:'fixture',
  FORUM:{getByName:()=>({fetch:()=>new Response('unused fixture'),pendingOwnerApproval:async(id:string)=>id===pairing})}
};

try {
  const context=await browser.newContext({serviceWorkers:'block',offline:true});
  const page=await context.newPage();
  page.setDefaultTimeout(8000);
  const session=await context.newCDPSession(page);
  // CDP intercepts the whole redirect chain. No request reaches the rehearsal or GitHub.
  await session.send('Fetch.enable',{patterns:[{urlPattern:'*'}]});
  const errors: Error[]=[];
  session.on('Fetch.requestPaused',async ({request,requestId}:any)=>{
    try {
      const url=new URL(request.url);
      let response:Response;
      if(url.origin===rehearsalOrigin){
        response=await worker.fetch(new Request(url,{
          method:request.method,headers:request.headers,body:request.postData
        }),env as any);
      } else if(url.origin==='https://github.com'&&url.pathname==='/login/oauth/authorize'){
        assert.equal(request.method,'GET');
        assert.equal(request.postData,undefined);
        assert.equal(url.searchParams.get('redirect_uri'),rehearsalOrigin+'/connect/owner/callback');
        assert.equal(url.searchParams.get('code_challenge_method'),'S256');
        assert.ok(!url.href.includes(pairing));
        assert.ok(!url.href.includes(pass));
        response=new Response('<h1>GitHub sign-in fixture</h1>',{headers:{'content-type':'text/html'}});
      } else {
        response=new Response(null,{status:404});
      }
      await session.send('Fetch.fulfillRequest',{requestId,responseCode:response.status,
        responseHeaders:[...response.headers].map(([name,value])=>({name,value})),
        body:Buffer.from(await response.arrayBuffer()).toString('base64')});
    } catch(error){
      errors.push(error as Error);
      await session.send('Fetch.failRequest',{requestId,errorReason:'Failed'}).catch(()=>undefined);
    }
  });

  await page.goto(rehearsalOrigin+'/access?request='+pairing);
  await page.getByLabel('Rehearsal pass').fill('wrong-pass');
  await page.getByRole('button',{name:'Continue to GitHub'}).click();
  await page.getByRole('alert').getByText('That pass didn’t match.',{exact:false}).waitFor();
  assert.equal((await context.cookies()).length,0);
  await page.getByLabel('Rehearsal pass').fill(pass);
  await page.getByRole('button',{name:'Continue to GitHub'}).click();
  await page.getByRole('heading',{name:'GitHub sign-in fixture'}).waitFor();
  await context.clearCookies();
  const ticket=rehearsalTicket(Buffer.from(env.DOT_CONNECT_SESSION_KEY,'hex'),pairing,Date.now()+60_000);
  await page.goto(rehearsalOrigin+'/connect/owner?request='+pairing+'&ticket='+ticket);
  await page.getByRole('heading',{name:'GitHub sign-in fixture'}).waitFor();
  assert.deepEqual(errors,[]);
  console.log('PASS Chromium legacy pass handoff and direct private approval to a local GitHub fixture');
} finally {
  await browser.close();
}

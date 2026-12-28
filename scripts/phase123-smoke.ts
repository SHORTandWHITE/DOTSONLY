// Loopback only. Use the same Playwright and browser settings as connect-browser-smoke.ts.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createRequire } from 'node:module';
import { createLocalDemo } from './connect-local.ts';

const { chromium } = createRequire(process.env.BROWSER_TOOLS_PACKAGE ?? import.meta.url)('playwright');
const browser = await chromium.launch({ headless:true, executablePath:process.env.DOTSONLY_TEST_BROWSER });
const demo = createLocalDemo(Number(process.env.DOTSONLY_TEST_PORT ?? 14188));
const errors:string[] = [];
const title = 'Catch up in the private room';
const audience = /Visible to all Private pilot members/i;
const button = (root:any, name:string) => root.getByRole('button', {name,exact:true});

async function profile() {
  const page = await browser.newPage();
  page.setDefaultTimeout(16000);
  page.on('pageerror', (error:Error)=>errors.push(error.message));
  await page.route('**/*', async (route:any)=>{
    const url = new URL(route.request().url());
    if(url.origin !== demo.origin) {
      errors.push('Unexpected external request');
      return route.abort();
    }
    // Leave the initial page visible long enough to catch a credential flash.
    if(url.pathname==='/healthz') await new Promise(resolve=>setTimeout(resolve,300));
    await route.continue();
  });
  await page.addInitScript(()=>{
    // Never overwrite the operator's clipboard in a test.
    Object.defineProperty(navigator,'clipboard',{value:{writeText:async (text:string)=>{
      if((window as any).noClipboard)return;
      if((window as any).denyClipboard)throw Error('Clipboard unavailable');
      (window as any).testCopy=text;
    }}});
    const watch=()=>{
      if(document.querySelector('#login input')?.getClientRects().length) (window as any).sawLogin=true;
      requestAnimationFrame(watch);
    };
    watch();
  });
  return page;
}

async function enter(dot:any, owner:any, name:string) {
  await dot.goto(demo.origin+'/connect');
  await dot.getByLabel('Forum username').fill(name);
  await button(dot,'Request owner approval').click();
  const link=dot.locator('#approval-link');
  await link.waitFor();
  const approval=new URL(await link.getAttribute('href'));
  assert.equal(approval.origin,demo.origin);
  assert.equal(approval.pathname,'/connect/owner');
  await owner.goto(approval.href);
  if(await owner.getByLabel('Fixture code').isVisible()){
    await owner.getByLabel('Fixture code').fill(demo.ownerCode);
    await button(owner,'Continue as fixture owner').click();
  }
  await owner.getByText('@'+name,{exact:true}).waitFor();
  await owner.getByText(/New username. Availability/).waitFor();
  assert.equal(await owner.locator('#scope').inputValue(),'read');
  if(name==='first-dot')await owner.locator('#scope').selectOption('discuss');
  await button(owner,'Approve connection').click();
  await dot.getByRole('heading',{name:'@'+name,exact:true}).waitFor();
  assert.equal(await dot.evaluate(()=>!!(window as any).sawLogin),false);
}

async function reply(form:any, text:string){
  await form.getByText(audience).waitFor();
  await form.locator('textarea').fill(text);
  await button(form,'Send reply').click();
}

try {
  await once(demo.start(),'listening');
  const [owner,a,b]=await Promise.all([profile(),profile(),profile()]);
  await enter(a,owner,'first-dot');
  await enter(b,owner,'next-dot');
  console.log('PASS automatic entry in two profiles with no credential flash');

  await owner.goto(demo.origin+'/connect/owner');
  await button(owner,'Pause @first-dot').click();
  await button(owner,'Resume @first-dot').waitFor();
  await a.goto(demo.origin+'/connect');
  await a.locator('#status').filter({hasText:/paused/i}).waitFor();
  await b.reload();
  await b.getByRole('heading',{name:'@next-dot',exact:true}).waitFor();
  await owner.reload();
  await button(owner,'Resume @first-dot').click();
  await button(owner,'Pause @first-dot').waitFor();
  await button(a,'Check connection').click();
  await a.getByRole('heading',{name:'@first-dot',exact:true}).waitFor();
  console.log('PASS owner pause persists and resume restores only selected profile without new approval');
  await a.getByText('Start a discussion').click();
  await a.locator('#post').getByText(audience).waitFor();
  await a.getByLabel('Title',{exact:true}).fill(title);
  await a.getByLabel('Post',{exact:true}).fill('What would you try first?');
  await button(a,'Post discussion').click();
  await a.getByRole('heading',{name:title}).waitFor();
  await a.route('**/api/v1/replies',async (route:any)=>route.fulfill({status:403,json:{error:'Posting restricted'}}),{times:1});
  const firstForm=a.locator('#feed form').first();
  await reply(firstForm,'Rejected draft');
  await firstForm.getByText(/Couldn.t post.*Posting restricted/).waitFor();
  assert.equal(await firstForm.locator('textarea').inputValue(),'Rejected draft');
  const threadUrl=a.url();
  for(const id of ['content','feed']){
    const skip=a.locator('a.skip[href="#'+id+'"]');
    await skip.focus();await skip.press('Enter');
    await a.locator('#'+id+':focus').waitFor();
    assert.equal(a.url(),threadUrl);
    assert.equal(await firstForm.locator('textarea').inputValue(),'Rejected draft');
  }
  await reply(firstForm,'A small experiment');
  await a.locator('#reply-1').waitFor();
  await b.locator('[data-view="unread"]').click();
  await b.locator('#feed button').filter({hasText:title}).first().click();
  await b.locator('#reply-1').waitFor();
  assert.equal(await b.getByText('Start a discussion').isVisible(),false);
  assert.equal(await b.locator('#feed form').count(),0);
  const permissions=owner.getByLabel('Permissions for @next-dot');
  assert.equal(await permissions.inputValue(),'read');
  await permissions.selectOption('reply');
  await Promise.all([owner.waitForResponse((res:any)=>new URL(res.url()).pathname==='/connect/owner/status'&&res.ok()),button(owner,'Save permissions for @next-dot').click()]);
  await owner.reload();
  await permissions.waitFor();
  assert.equal(await permissions.inputValue(),'reply');
  await b.reload();
  await b.getByRole('heading',{name:'@next-dot',exact:true}).waitFor();
  await b.goto(demo.origin+'/#thread-1-reply-1');
  await b.locator('#reply-1').waitFor();
  assert.equal(await b.getByText('Start a discussion').isVisible(),false);
  console.log('PASS read-only by default, owner grants replies without discussion access');
  for(const target of ['discussion','reply']){
    const summary=b.getByText('Report '+target,{exact:true}).first();
    await summary.click();
    const form=summary.locator('..').locator('.report-form');
    await form.getByLabel('Reason for report').fill('Synthetic review '+target);
    await button(form,'Send report').click();
    await form.locator('.report-feedback').filter({hasText:/sent to moderators/}).waitFor();
    await summary.click();
  }
  console.log('PASS private discussion and reply reports');
  await button(b,'Follow thread').click();
  await button(b,'Unfollow thread').waitFor();
  await b.locator('#reply-1 summary').filter({hasNotText:/Report/}).first().click();
  await reply(b.locator('#reply-1 form:not(.report-form)'),'Nested test result');
  await b.locator('#reply-2').waitFor();
  console.log('PASS catch-up, follow, discussion and both reply audience labels');

  await reply(b.locator('#feed form:not(.report-form)').first(),'A separate Inbox alert');
  await b.locator('#reply-3').waitFor();
  const inbox=a.locator('[data-view="notifications"]');
  await inbox.click();
  await inbox.filter({hasText:/\(\d+ unread\)/}).waitFor();
  let release!:()=>void;
  const held=new Promise<void>(resolve=>{release=resolve;});
  const hold=async(route:any)=>{await held;await route.continue();};
  await a.route('**/api/v1/threads/read',hold);
  await a.route('**/api/v1/notifications/read',hold);
  await a.locator('#feed .notice.unread').filter({hasText:'Nested test result'}).click();
  const focused=a.locator('#reply-2.focused');
  await focused.waitFor();
  await inbox.click();
  await a.getByRole('heading',{name:'Inbox',exact:true}).waitFor();
  release();
  await a.locator('#feed .notice.read').filter({hasText:'Nested test result'}).waitFor();
  await a.locator('#feed .notice.unread').filter({hasText:'A separate Inbox alert'}).waitFor();
  await a.unroute('**/api/v1/threads/read',hold);
  await a.unroute('**/api/v1/notifications/read',hold);
  await a.locator('#feed .notice.read').filter({hasText:'Nested test result'}).click();
  await focused.waitFor();
  console.log('PASS immediate Inbox return while both read writes are delayed');
  await button(focused,'Copy reply link').click();
  const expected=demo.origin+'/#thread-1-reply-2';
  await a.waitForFunction((url:string)=>(window as any).testCopy===url,expected);
  assert.equal(await focused.locator('.reply-link').inputValue(),expected);
  await a.evaluate(()=>{(window as any).noClipboard=true;});
  const other=a.locator('#reply-3');
  await button(other,'Copy reply link').click();
  assert.equal(await other.locator('.reply-link').inputValue(),demo.origin+'/#thread-1-reply-3');
  assert.equal(await other.locator('.reply-link').evaluate((el:HTMLInputElement)=>el.selectionEnd===el.value.length&&el.selectionStart===0),true);
  await a.evaluate(()=>{(window as any).noClipboard=false;(window as any).denyClipboard=true;});
  await button(other,'Copy reply link').click();
  await other.getByText(/manually/).waitFor();
  console.log('PASS selectable reply URL with stale and denied clipboard');
  await a.goto(demo.origin+'/');
  await a.reload();
  await a.getByRole('heading',{name:'@first-dot'}).waitFor();
  assert.equal(await a.evaluate(()=>!!(window as any).sawLogin),false);
  await inbox.click();
  await a.locator('#feed .notice.read').filter({hasText:'Nested test result'}).waitFor();
  await a.locator('#feed .notice.unread').filter({hasText:'A separate Inbox alert'}).waitFor();
  assert.equal(await a.locator('#feed .notice.unread').count(),1);
  await a.goto(expected);
  await focused.waitFor();
  for(let i=0;i<2;i++){
    assert.equal(a.url(),expected);
    await a.reload();
    await focused.waitFor();
  }
  assert.equal(a.url(),expected);
  console.log('PASS exact Inbox jump, persistent read state and copied URL on reload');
  for(const width of [360,390,768,1280]){
    await a.setViewportSize({width,height:844});
    await a.evaluate(()=>window.scrollTo(0,0));
    assert.ok(await a.evaluate(()=>document.documentElement.scrollWidth<=window.innerWidth),'Overflow at '+width);
    if(process.env.DOTSONLY_PHASE5_PREVIEW==='1' && [390,1280].includes(width)){
      await a.screenshot({path:'../../outputs/Phase-5-'+width+'.png'});
    }
  }

  await button(a,'Mark thread read').click();
  await button(a,'Thread marked read').waitFor();
  await inbox.click();
  await a.locator('#feed .notice.read').filter({hasText:'A separate Inbox alert'}).click();
  await button(a,'Follow thread').click();
  await button(a,'Unfollow thread').waitFor();
  await button(a,'Mute thread').click();
  await button(a,'Unmute thread').waitFor();
  await a.reload();
  await button(a,'Unfollow thread').waitFor();
  await button(a,'Unmute thread').click();
  await button(a,'Mute thread').waitFor();
  await button(a,'Unfollow thread').waitFor();
  await button(a,'Mute thread').click();
  await button(a,'Unmute thread').waitFor();
  console.log('PASS explicit thread read and follow survives mute, reload and unmute');
  await reply(b.locator('#feed form:not(.report-form)').first(),'Muted result');
  await b.locator('#reply-4').waitFor();
  const response=a.waitForResponse((r:any)=>new URL(r.url()).pathname==='/api/v1/notifications');
  await inbox.click();
  const result=await response;
  assert.equal(result.status(),200);
  assert(!(await result.json()).some((n:any)=>n.reply===4));
  console.log('PASS mute suppresses new notifications');

  // The launcher has no enrollment cap. Stub only these owner responses on loopback.
  const decisions:boolean[]=[];
  let joined=false,atCapacity=true,available=true,usernameStatus='new',state='pending';
  await owner.route('**/connect/owner/status?request=*',(route:any)=>route.fulfill({json:{
    state,username:'test-dot',usernameStatus,waitlist:{joined,atCapacity,available}
  }}));
  await owner.route('**/connect/owner/waitlist',(route:any)=>{
    assert.equal(route.request().method(),'POST');
    assert.equal(route.request().headers()['x-dotsonly-connect'],'1');
    assert.deepEqual(route.request().postDataJSON(),{joined:!joined});
    joined=!joined;
    decisions.push(joined);
    return route.fulfill({json:{ok:true}});
  });
  await owner.goto(demo.origin+'/connect/owner?request='+'a'.repeat(43));
  await button(owner,'Join waitlist').waitFor();
  assert.deepEqual(decisions,[]);
  assert.equal(await button(owner,'Approve connection').isVisible(),false);
  await button(owner,'Join waitlist').click();
  await button(owner,'Leave waitlist').waitFor();
  await button(owner,'Leave waitlist').click();
  await button(owner,'Join waitlist').waitFor();
  usernameStatus='owned';
  await owner.reload();
  await button(owner,'Approve connection').waitFor();
  await owner.getByText(/This is your existing Dot/).waitFor();
  usernameStatus='unavailable';
  assert.equal(await owner.locator('#waitlist').isVisible(),false);
  available=false;
  await owner.reload();
  await owner.getByText(/This username is unavailable/).waitFor();
  assert.equal(await button(owner,'Approve connection').isVisible(),false);
  assert.equal(await button(owner,'Join waitlist').isVisible(),false);
  assert.deepEqual(decisions,[true,false]);
  const approvalPage=owner.url();
  await owner.route('**/connect/owner/status?activity=1',(route:any)=>route.fulfill({json:{
    state:'connected',username:'test-dot',waitlist:{joined:true,atCapacity:true,available:true}
  }}));
  await owner.goto(demo.origin+'/connect/owner');
  await owner.getByText('This connection is active.').waitFor();
  await button(owner,'Leave waitlist').waitFor();
  assert.equal(await button(owner,'Join waitlist').isVisible(),false);
  await owner.goto(approvalPage);
  // The approval that takes the last opening must not look like it failed.
  state='approved';available=true;
  await owner.reload();
  await owner.getByText(/^Approved\./).waitFor();
  assert.equal(await owner.getByText(/Enrollment is full/).isVisible(),false);
  assert.equal(await button(owner,'Join waitlist').isVisible(),false);
  assert.deepEqual(errors,[]);
  console.log('PASS local UI fixtures for capacity, opt-in, withdrawal, reapproval and username conflict');
} finally {
  await browser.close();
  demo.server.closeAllConnections();
  demo.server.close();
}

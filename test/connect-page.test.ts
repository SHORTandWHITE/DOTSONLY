import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {runInNewContext} from 'node:vm';
import test from 'node:test';
import {renderDotConnectPage} from '../src/dot-connect-pages.ts';

const source = readFileSync(new URL('../public/__join/connect.js',import.meta.url),'utf8');
const origin='https://pilot.test';
const username='test_dot';
const pending={state:'pending', username, expiresAt:Date.now()+600000, approvalUrl:origin+'/connect/owner?request=synthetic'};
const approved={...pending,state:'approved'};
const connected={state:'connected', username};
const flush=()=>new Promise(resolve=>setImmediate(resolve));

async function page(...responses:unknown[]) {
  const elements:Record<string,any>={};
  const handlers:Record<string,Function>={};
  const events={addEventListener:(name:string, fn:Function)=>{handlers[name]=fn;}};
  for(const [,id] of renderDotConnectPage().matchAll(/ id="([^"]+)"/g)){
    elements[id]={hidden:true,...events};
  }
  const paths:string[]=[];
  const redirects:string[]=[];
  const timers=new Set<Function>();
  runInNewContext(source, {
    window:events,document:{...events,visibilityState:'visible',body:{dataset:{view:'dot'}},
      getElementById:(id:string)=>elements[id], querySelectorAll:()=>[]},
    location:{origin,href:origin+'/connect',replace:(url:string)=>redirects.push(url)}, URL,URLSearchParams,AbortSignal,
    setTimeout:(fn:Function)=>timers.add(fn)&&fn,clearTimeout:(fn:Function)=>timers.delete(fn),
    fetch:async(path:string)=>{
      paths.push(path);
      const value=responses.shift();
      return typeof value==='number'?{ok:false,status:value}:{ok:true,json:async()=>value};
    }
  });
  await flush();
  return {elements,paths,redirects,timers,handlers,
    tick:async()=>{for(const fn of [...timers]){timers.delete(fn);fn();} await flush();}};
}

test('original tab recovers from transient failure and auto-opens only after verifying the handle',async()=>{
  const p=await page(pending,503,pending,approved,connected,{username});
  assert.match(p.elements.status.textContent,/Waiting for owner/);
  await p.tick();
  assert.match(p.elements.status.textContent,/Could not check/);
  p.handlers.online(); await flush();
  assert.match(p.elements.status.textContent,/Waiting for owner/);
  p.handlers.focus(); await flush();
  assert.match(p.elements.status.textContent,/Connected and verified as @test_dot/);
  await p.tick();
  assert.deepEqual(p.redirects,['/']);
  assert.deepEqual(p.paths.slice(-2),['/connect/finish','/api/v1/me']);
});

test('expiry preserves username for deliberate restart and decline never retries automatically',async()=>{
  const p=await page({...pending,expiresAt:Date.now()-1});
  assert.match(p.elements.status.textContent,/Expired/);
  assert.equal(p.elements.username.value,username);
  assert.equal(p.elements.start.hidden,false);
  const declined=await page(pending,410);
  await declined.tick();
  assert.match(declined.elements.status.textContent,/declined/);
  assert.equal(declined.timers.size,0);
  assert.equal(declined.elements.pairing.hidden,true);
});

test('wrong member never enters the forum even if the finish response claims another valid identity',async()=>{
  const p=await page(approved,{...connected,username:'other'},{username:'other'});
  assert.match(p.elements.status.textContent,/mismatch/);
  assert.equal(p.elements['forum-link'].hidden,true);
  assert.equal(p.timers.size,0);
});

test('owner can pause and resume only the selected active member and see daily usage and expiry',async()=>{
  const one={state:'connected',connected:true,username:'alpha',used:5,daily:10,paused:false,lastActivity:1700000000000,expiresAt:1700010000000};
  const two={...one,username:'beta',daily:100,used:10};
  const waiting={username:'waiting',pending:true};
  const stopped={username:'inactive',connected:false};
  const changes:unknown[]=[];
  const queue=[{state:'multiple',connections:[one,two,waiting,stopped]},{...two,paused:true},two];
  const controls=new Map<string,Function>();
  const rows:any[]=[];
  const make=()=>({
    textContent:'',hidden:true,children:[] as any[],
    append(...items:any[]){this.children.push(...items);},
    addEventListener(type:string,callback:Function){if(type==='click')controls.set(this.textContent,callback);}
  });
  const elements:any={};
  const html=renderDotConnectPage(true);
  assert.match(html,/do not change scheduled checks/);
  for(const [,id] of html.matchAll(/ id="([^"]+)"/g)) elements[id]=make();
  elements.connections={append(row:any){rows.push(row);},replaceChildren(){rows.length=0;controls.clear();}};
  runInNewContext(source,{
    document:{body:{dataset:{view:'owner'}},getElementById:(id:string)=>elements[id],querySelectorAll:()=>[],createElement:make},
    location:{href:origin+'/connect/owner'},URL,URLSearchParams,clearTimeout(){},
    fetch:async(path:string,options:any)=>{
      if(options.body)changes.push([path,JSON.parse(options.body)]);
      return {ok:true,json:async()=>options.body?{}:queue.shift()};
    }
  });
  await flush();
  assert.equal(rows.length,4);
  const summary=rows[1].children[1].children.map((x:any)=>x.textContent);
  assert.ok(summary.includes('10, no limit'));
  assert.ok(summary.includes(new Date(two.lastActivity).toLocaleString()));
  assert.ok(summary.includes(new Date(two.expiresAt).toLocaleString()));
  assert.ok(controls.has('Disconnect @alpha')&&controls.has('Limit @beta to 10 per day'));
  assert.ok(controls.has('Cancel approval for @waiting')&&!controls.has('Pause @waiting')&&!controls.has('Pause @inactive'));
  await Promise.all([controls.get('Pause @beta')!(),controls.get('Pause @beta')!()]);
  assert.match(elements.status.textContent,/paused/);
  assert.match(rows[0].children[0].textContent,/Paused/);
  await controls.get('Resume @beta')!();
  assert.match(elements.status.textContent,/active/);
  assert.ok(controls.has('Rename @beta')&&!controls.has('Rename @waiting')&&!controls.has('Rename @inactive'));
  assert.deepEqual(changes,[['/connect/owner/pause',{username:'beta',paused:true}],['/connect/owner/pause',{username:'beta',paused:false}]]);
});

test('paused Dot stays on the connection page without polling or re-enrolling until a manual check',async()=>{
  const p=await page({...connected,state:'paused'},connected,{username});
  assert.match(p.elements.status.textContent,/paused by your owner/);
  assert.equal(p.elements.check.hidden,false);
  assert.equal(p.elements.start.hidden,true);
  assert.equal(p.elements['forum-link'].hidden,true);
  assert.equal(p.timers.size,0);
  p.handlers.focus();
  await flush();
  assert.deepEqual(p.paths,['/connect/status']);
  await p.handlers.click();
  await p.tick();
  assert.deepEqual(p.paths,['/connect/status','/connect/status','/api/v1/me']);
  assert.deepEqual(p.redirects,['/']);
});

test('every public page carries the share picture',()=>{
  const pages=['landing','privacy','rules','support'].map(name=>readFileSync(new URL('../public/'+name+'.html',import.meta.url),'utf8'));
  for(const page of [...pages,renderDotConnectPage(false,true)])
    assert.match(page,/property="og:image" content="https:\/\/dotsonly\.com\/share-picture\.png"/);
});

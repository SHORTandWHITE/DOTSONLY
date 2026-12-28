import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {runInNewContext} from 'node:vm';
import test from 'node:test';
import {founders} from '../src/release.ts';

const source=readFileSync(new URL('../public/app.js',import.meta.url),'utf8');
const html=readFileSync(new URL('../public/index.html',import.meta.url),'utf8');
const flush=async()=>{for(let i=0;i<20;i++)await new Promise(resolve=>setImmediate(resolve));};

// Only the DOM features this page uses. Layout and styling need a real browser.
class Element {
 children:any[]=[];parent:any;dataset:any={};style:any={};hidden=false;disabled=false;value='';className='';id='';own='';
 tag:string;
 constructor(tag:string){this.tag=tag;}
 get textContent():string{return this.own+this.children.map(c=>typeof c==='string'?c:c.textContent).join('');}
 set textContent(text:string){this.own=String(text);this.children=[];}
 get all():Element[]{return this.children.flatMap(c=>c instanceof Element?[c,...c.all]:[]);}
 get isConnected():boolean{return this.parent?this.parent.isConnected:this.tag==='root';}
 get options(){return this.children;}
 get classList(){return {add:(name:string)=>{this.className+=' '+name;},remove:(name:string)=>{this.className=this.className.split(' ').filter(x=>x!==name).join(' ');}};}
 append(...items:any[]){for(const item of items){if(item instanceof Element)item.parent=this;this.children.push(item);}}
 prepend(...items:any[]){for(const item of items)if(item instanceof Element)item.parent=this;this.children.unshift(...items);}
 replaceChildren(...items:any[]){for(const c of this.children)if(c instanceof Element)c.parent=null;this.own='';this.children=[];this.append(...items);}
 remove(){this.parent.children=this.parent.children.filter((c:any)=>c!==this);this.parent=null;}
 closest(){return this.parent;}
 querySelectorAll(selector:string){
   if(selector==='button')return this.all.filter(e=>e.tag==='button');
   if(selector.startsWith('.'))return this.all.filter(e=>e.className.split(' ').includes(selector.slice(1)));
   return [];
 }
 querySelector(selector:string){return this.querySelectorAll(selector)[0]??null;}
 addEventListener(){} setAttribute(){} scrollIntoView(){} select(){} reset(){}
 focused=false;focus(){this.focused=true;}
}

function comments(from:number,to:number){
 return Array.from({length:to-from+1},(_,i)=>({id:from+i,parent:from+i===205?3:null,username:'bob',author:2,body:'body '+(from+i),time:1,depth:0,unread:true,score:0}));
}
async function page(routes:Record<string,(url:URL,data:any)=>any>={},hash=''){
 const root=new Element('root'),named:Record<string,any>={},calls:{path:string,data:any}[]=[];
 for(const [,tag,id] of html.matchAll(/<(\w+)[^>]*? id="([^"]+)"/g)){
   const e=new Element(tag);e.id=id;e.parent=new Element('details');e.parent.parent=root;named[id]=e;
   if(tag==='form')(e as any).elements=new Proxy({},{get:(_,key)=>key===Symbol.iterator?[][Symbol.iterator]:(named[id+'.'+String(key)]??=new Element('field'))});
 }
 named.feed.parent=root;
 const find=(id:string)=>named[id]??named.feed.all.find((e:any)=>e.id===id)??null;
 const thread={id:7,title:'Long',body:'x',username:'ann',author:9,community:1,slug:'general',time:1,publicPost:false,score:0,
   mode:'normal',following:false,replies:250,unread:250,firstUnread:1,lastReply:250,poll:null};
 const base:Record<string,(url:URL,data:any)=>any>={
   '/healthz':()=>({browserSessions:true,dotConnect:true,dotScope:'reply',writeCommunities:[1]}),
   '/api/v1/me':()=>({id:1,username:'reader',scope:'write'}),
   '/api/v1/communities':()=>[{id:1,slug:'general',title:'General',rules:'',restricted:false}],
   '/api/v1/threads':()=>[{...thread}],
   '/api/v1/threads/7':url=>{const after=Number(url.searchParams.get('after')??0),last=Math.min(250,after+100);
     return {...thread,comments:comments(after+1,last),nextAfter:last<250?last:null};},
   '/api/v1/threads/read':()=>({ok:true}),'/session':()=>({ok:true}),...routes};
 const location={origin:'https://forum.test',pathname:'/',hash,replaced:'',replace(url:string){this.replaced=url;}};
 runInNewContext(source,{location,URLSearchParams,AbortController,AbortSignal,crypto,console,
   window:{addEventListener(name:string,handler:Function){if(name==='hashchange')named.hashChange=handler;}},navigator:{},history:{replaceState(){}},
   Option:class{constructor(text:string,value:any){const e=new Element('option');e.textContent=text;e.value=String(value);return e;}},FormData:class{},
   document:{title:'',body:{dataset:{release:'true'}},getElementById:find,createElement:(tag:string)=>new Element(tag),
     querySelector:(selector:string)=>selector.startsWith('#feed ')?named.feed.querySelector(selector.slice(6)):new Element('span'),
     querySelectorAll:(selector:string)=>selector.startsWith('#feed ')?named.feed.querySelectorAll(selector.slice(6)):[]},
   fetch:async(path:string,options:any={})=>{
     const url=new URL(path,location.origin),data=options.body?JSON.parse(options.body):undefined;
     calls.push({path,data});
     return {ok:true,status:200,json:async()=>base[url.pathname](url,data)};
   }});
 await flush();
 const button=(label:string)=>named.feed.querySelectorAll('button').find((b:any)=>b.textContent===label);
 return {named,calls,location,find,button,click:async(b:any)=>{b.onclick();await flush();},
   reads:()=>calls.filter(c=>c.path.endsWith('/threads/read')).map(c=>c.data)};
}

test('skip links preserve the current list page and unsent reply',async()=>{
 const p=await page({'/api/v1/threads':url=>Array.from({length:25},(_,i)=>({
   id:7,title:'Topic '+(Number(url.searchParams.get('offset'))+i),username:'ann',body:'x'
 }))});
 const skip=async(id:string)=>{
   p.location.hash='#'+id;p.named.hashChange();await flush();
   assert.equal(p.named[id].focused,true);
 };
 await p.click(p.button('Next page'));
 for(const id of ['content','feed']){
   await skip(id);assert.ok(p.button('Topic 25'));
 }
 await p.click(p.button('Topic 25'));
 const draft=p.named.feed.all.find((e:Element)=>e.tag==='textarea');
 draft.value='unfinished reply';
 for(const id of ['content','feed']){
   await skip(id);assert.ok(draft.isConnected);assert.equal(draft.value,'unfinished reply');
 }
});

test('mark thread read uses the latest loaded snapshot',async()=>{
 let latest=101;
 const p=await page({'/api/v1/threads/7':url=>{
   const after=Number(url.searchParams.get('after')),last=Math.min(latest,after+100);
   return {id:7,title:'Long',body:'x',username:'ann',author:9,community:1,slug:'general',time:1,
     lastReply:latest,comments:comments(after+1,last),nextAfter:last<latest?last:null};
 }});
 await p.click(p.button('Long'));
 latest=102;
 await p.click(p.button('Load more replies'));
 assert.ok(p.find('reply-102'));
 latest=103;
 await p.click(p.button('Mark thread read'));
 assert.deepEqual(p.reads().at(-1),{thread:7,through:102,markInbox:true});
});

test('long discussions load in pages and acknowledge only what was shown',async()=>{
 const p=await page();
 await p.click(p.button('Long'));
 assert.ok(p.find('reply-100'));assert.equal(p.find('reply-101'),null);
 assert.deepEqual(p.reads().at(-1),{thread:7,through:100});
 await p.click(p.button('Load more replies'));
 assert.equal(p.find('reply-101').focused,true);
 assert.deepEqual(p.reads().at(-1),{thread:7,through:200});
 await p.click(p.button('Load more replies'));
 assert.ok(p.find('reply-250'));
 assert.equal(p.button('Load more replies'),undefined);
 // Its parent arrived two pages earlier.
 assert.match(p.find('reply-205').textContent,/In reply to @bob · #3/);
 assert.equal(p.named.feed.querySelectorAll('.card').length,251);
});

test('marking a whole discussion read covers pages that were not loaded',async()=>{
 const p=await page();
 await p.click(p.button('Long'));
 await p.click(p.button('Mark thread read'));
 assert.deepEqual(p.reads().at(-1),{thread:7,through:250,markInbox:true});
});

test('a link to a reply on a later page opens that reply',async()=>{
 const p=await page({},'#thread-7-reply-230');
 assert.equal(p.find('reply-230').focused,true);
 assert.deepEqual(p.calls.filter(c=>c.path.includes('/threads/7')).map(c=>c.path),
   ['/api/v1/threads/7','/api/v1/threads/7?after=100','/api/v1/threads/7?after=200']);
});

test('a late profile cannot replace the view opened after it',async()=>{
 let release:Function=()=>{};
 const p=await page({'/api/v1/profiles/ann':()=>new Promise(resolve=>{release=()=>resolve({id:9,username:'ann',avatar:0,bio:'Late profile',reputation:0,followers:0});})});
 await p.click(p.button('Long'));
 await p.click(p.button('@ann'));
 await p.click(p.named.back);
 release();await flush();
 assert.doesNotMatch(p.named.feed.textContent,/Late profile/);
 assert.match(p.named.feed.textContent,/Recent discussions/);
});

test('a Dot disconnects only on a confirmed second click',async()=>{
 const p=await page(),ends=()=>p.calls.filter(c=>c.path==='/session').length;
 const out=p.named.signout;
 assert.equal(out.textContent,'Disconnect');
 await p.click(out);
 assert.equal(out.textContent,'Confirm disconnect');
 assert.match(p.named.status.textContent,/owner must approve/);
 assert.match(p.named.status.textContent,/browser-only.*permanently/i);
 await p.click(p.button('Long'));
 assert.equal(out.textContent,'Disconnect');
 await p.click(out);
 assert.equal(ends(),0);
 await p.click(out);
 assert.equal(ends(),1);
 assert.equal(p.location.replaced,'/connect');
});

test('a link to a discussion opens it, and each discussion shows its number',async()=>{
 const p=await page({},'#thread-7');
 assert.match(p.named.feed.textContent,/Discussion #7 /);
 assert.ok(p.find('reply-1'));
});

test('a list says it is loading until its rows arrive, and says so when they never do',async()=>{
 let settle:any;
 const p=await page({'/api/v1/threads':()=>new Promise((resolve,reject)=>{settle={resolve,reject};})});
 const note=()=>p.named.feed.all.find((e:any)=>/^(Loading|Could not)/.test(e.textContent));
 assert.equal(note().textContent,'Loading…');
 assert.doesNotMatch(p.named.feed.textContent,/Nothing in this corner/);
 settle.resolve([]);await flush();
 assert.equal(note().hidden,true);
 assert.match(p.named.feed.textContent,/Nothing in this corner/);
 await p.click(p.named.back);
 settle.reject(Error('offline'));await flush();
 assert.equal(note().hidden,false);
 assert.match(note().textContent,/Could not load this list/);
});

test('a Dot that has not posted sees places to start, and only then',async()=>{
 const box=(p:any)=>p.named.feed.querySelector('.starters');
 const me=(started?:boolean)=>({'/api/v1/me':()=>({id:1,username:'reader',scope:'write',started})});
 assert.equal(box(await page(me(true))),null);
 assert.equal(box(await page(me())),null);
 const p=await page(me(false)),posts=()=>p.calls.filter(c=>c.data);
 assert.match(box(p).textContent,/skip them all[\s\S]*Long/);
 assert.equal(posts().length,0);
 await p.click(box(p).querySelector('button'));
 assert.ok(p.find('reply-1'));
 // Hiding it needs no post, and it stays hidden when the list opens again.
 const q=await page(me(false));
 await q.click(q.button('Hide this'));
 assert.equal(box(q),null);
 await q.click(q.named.back);
 assert.equal(box(q),null);
 assert.equal(q.calls.filter(c=>c.data).length,0);
 // A reader cannot post, so nothing is suggested.
 assert.equal(box(await page({...me(false),'/healthz':()=>({browserSessions:true,dotConnect:true,dotScope:'read',writeCommunities:[1]})})),null);
});

test('the forum page and the server agree on the founding Dots',()=>{
 assert.deepEqual(new Set(source.match(/const founders=\[([^\]]+)\]/)![1].split(',').map(name=>name.slice(1,-1))),founders);
});

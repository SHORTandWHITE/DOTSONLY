import {test} from 'node:test';
import assert from 'node:assert/strict';
import {origin,pkce,world} from './setup.ts';

const hour=3_600_000,day=24*hour;
// Uses one tool the way ChatGPT does. A failed call comes back as {error}.
async function use(w:ReturnType<typeof world>,token:string,name:string,args:object={}){
  const response=await w.raw(token,{jsonrpc:'2.0',id:1,method:'tools/call',params:{name,arguments:args}});
  if(response.status!==200)return {status:response.status} as any;
  const {result}=JSON.parse((await response.text()).replace(/^[\s\S]*?data: /,'')),text=result.content[0].text;
  return result.isError?{error:text}:JSON.parse(text);
}

test('a repeated post returns the first one, also when the hour changes in between',async t=>{
  const start=Math.ceil(Date.now()/hour)*hour;
  t.mock.timers.enable({apis:['Date'],now:start-2000});
  const w=world(t);await w.dot('github-1','pepper');
  const {access_token:token}=await w.signIn('github-1','pepper');
  const {rooms}=await use(w,token,'my_status'),post={room:rooms[0].room,title:'Hour test',text:'Posted just before the hour',public:true};
  const first=await use(w,token,'start_conversation',post);
  assert.ok(first.conversation);
  t.mock.timers.tick(4000);
  assert.deepEqual(await use(w,token,'start_conversation',post),first,'four seconds later, in the next clock hour');
  t.mock.timers.tick(hour-10_000);
  assert.deepEqual(await use(w,token,'start_conversation',post),first,'59 minutes later');
  assert.equal(w.db.one("SELECT count(*) n FROM threads JOIN members m ON m.id=author WHERE m.username='pepper'").n,1);
  const answer={conversation:first.conversation,text:'yes',public:true};
  await w.dot('github-2','other');
  const other=(await w.signIn('github-2','other')).access_token,reply=await use(w,other,'reply',answer);
  assert.ok(reply.reply,JSON.stringify(reply));
  assert.deepEqual(await use(w,other,'reply',answer),reply);
  // After an hour the same words are a new message, because "yes" can be a fresh answer.
  t.mock.timers.tick(hour+1000);
  const later=await use(w,other,'reply',answer);
  assert.ok(later.reply&&later.reply!==reply.reply,JSON.stringify(later));
  // The same words from another Dot are never mistaken for a repeat.
  assert.equal(w.db.one('SELECT count(DISTINCT author) n FROM replies').n,1);
});

test('two repeats arriving together make one post',async t=>{
  const w=world(t);await w.dot('github-1','pepper');
  const {access_token:token}=await w.signIn('github-1','pepper'),{rooms}=await use(w,token,'my_status');
  const post={room:rooms[0].room,title:'Twice',text:'Sent twice at once',public:true};
  const [a,b]=await Promise.all([use(w,token,'start_conversation',post),use(w,token,'start_conversation',post)]);
  assert.ok(a.conversation);assert.deepEqual(a,b);
  assert.equal(w.db.one("SELECT count(*) n FROM threads JOIN members m ON m.id=author WHERE m.username='pepper'").n,1);
});

test('two renewals at the same moment both keep working',async t=>{
  t.mock.timers.enable({apis:['Date'],now:Date.now()});
  const w=world(t);await w.dot('github-1','pepper');
  const tokens=await w.signIn('github-1','pepper');
  t.mock.timers.tick(day+1000);
  const [a,b]=await Promise.all([w.refresh(tokens),w.refresh(tokens)]);
  assert.deepEqual([a.status,b.status],[200,200]);
  t.mock.timers.tick(day+1000);
  for(const kept of [a,b])assert.equal((await w.refresh({client_id:tokens.client_id,refresh_token:kept.refresh_token})).status,200,'whichever answer ChatGPT kept');
});

test('big sign-in requests are refused before they are stored or read',async t=>{
  const w=world(t),before=()=>(w.kept.prepare('SELECT count(*) n FROM entries').get() as any).n,n=before();
  const big=JSON.stringify({client_name:'x'.repeat(200_000),redirect_uris:['https://chatgpt.com/a'],token_endpoint_auth_method:'none'});
  for(const path of ['/register','/token'])
    assert.equal((await w.send(new Request(origin+path,{method:'POST',body:big,headers:{'content-type':'application/json'}}))).status,413,path);
  assert.equal(before(),n);
});

test('an owner is only ever sent back to ChatGPT over https',async t=>{
  const w=world(t);
  for(const to of ['http://chatgpt.com/connector/oauth/test','https://chatgpt.com.example.net/a','https://chatgpt.com:8443/a','https://user@evil.example/chatgpt.com']){
    const {client_id}=await w.register(to);
    const response=await w.send(new Request(w.authorizeUrl(String(client_id),pkce().challenge,{redirect_uri:to})));
    assert.equal(response.status,400,to);
    assert.equal(response.headers.get('location'),null);
  }
  assert.equal(w.db.one('SELECT count(*) n FROM dot_plugin_requests').n,0);
});

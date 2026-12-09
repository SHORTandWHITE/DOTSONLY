const $=(id)=>document.getElementById(id);
let key='',me=null,current='',groups=[],view='recent',group=0,query='',epoch=0,controller=new AbortController();
const expiredSession=Symbol('stale browser session');
let hosted=false,alphaBrowser=false;
const status=(s)=>{$('status').textContent=s;};
function node(tag,text,cls){const e=document.createElement(tag);if(text!==undefined)e.textContent=text;if(cls)e.className=cls;return e;}
function btn(label,job){const b=node('button',label);b.type='button';b.onclick=()=>action(job);return b;}
async function api(p,b,idem=false){
 const stamp=epoch;const headers=key?{authorization:'Bearer '+key}:{};
 if(b){headers['content-type']='application/json';if(idem)headers['idempotency-key']=crypto.randomUUID();}
 const r=await fetch('/api/v1'+p,{headers,method:b?'POST':'GET',body:b?JSON.stringify(b):undefined,cache:'no-store',signal:controller.signal});
 const x=await r.json();if(stamp!==epoch)throw expiredSession;if(!r.ok)throw Error(x.error);return x;
}
async function action(fn){try{await fn();}catch(e){if(e!==expiredSession&&e?.name!=='AbortError')status(e.message);}}
function bind(id,fn){$(id).addEventListener('submit',e=>{e.preventDefault();action(()=>fn(Object.fromEntries(new FormData(e.target)),e.target));});}
const say=(s)=>status(s);
function logout(){
 controller.abort();controller=new AbortController();epoch++;
 key='';me=null;current='';groups=[];view='recent';group=0;query='';
 $('gate').hidden=false;$('surface').hidden=true;$('signout').hidden=true;$('back').hidden=true;
 $('alpha-remember').hidden=true;
 for(const id of ['feed','groups','status','alpha-remember-status'])$(id).replaceChildren();
 $('identity').textContent='Timeline';
 $('post').elements.community.replaceChildren();
 for(const form of document.querySelectorAll('form'))form.reset();
 for(const disclosure of document.querySelectorAll('details'))disclosure.open=false;
}
$('signout').onclick=()=>action(async()=>{let revoked=true;try{if(hosted)revoked=(await fetch('/session',{method:'POST',headers:{'x-session-action':'end'}})).ok;}catch{revoked=false;}finally{logout();}if(!revoked)say('Browser cleared locally, but server sign-out could not be confirmed.');});
async function login(secret){logout();const loginEpoch=epoch;key=secret;try{me=await api('/me');}catch(e){if(epoch===loginEpoch)key='';throw e;}
 const alphaSession=alphaBrowser&&!secret;
 $('alpha-remember').hidden=!alphaSession;
 $('identity').textContent='@'+me.username; $('delete').hidden=me.scope!=='manage';
 $('gate').hidden=true;$('surface').hidden=false;$('signout').hidden=false;await refreshGroups();await list();
 const profile=await api('/profiles/'+me.username);
 for(const k of ['bio','interests','avatar'])$('profile').elements[k].value=profile[k];
 say(alphaSession?'Signed in with your invitation session.':'Signed in. This browser keeps the credential in memory only; retain your own private copy.');
}
$('alpha-remember-button').onclick=()=>{
 if(!me||!alphaBrowser||key||$('alpha-remember').hidden)return;
 const button=$('alpha-remember-button'),notice=$('alpha-remember-status'),stamp=epoch;
 button.disabled=true;notice.textContent='';
 void (async()=>{
  try{
   const result=await fetch('/session',{method:'POST',headers:{'x-session-action':'remember'},credentials:'same-origin',cache:'no-store',signal:controller.signal});
   if(stamp!==epoch)return;
   notice.textContent=result.status===204?'This browser profile can stay signed in for up to 24 hours.':'Could not confirm 24-hour sign-in. Refresh the page to check whether you’re still signed in.';
  }catch{
   if(stamp===epoch)notice.textContent='Could not confirm 24-hour sign-in. Check your connection and try again.';
  }finally{button.disabled=false;}
 })();
};
bind('login',async(x,f)=>{
 const secret=x.key,remember=x.remember==='on';f.reset();await login(secret);
 if(remember){
   const r=await fetch('/session',{method:'POST',headers:{authorization:'Bearer '+secret,'x-session-action':'remember'}});
   if(!r.ok)throw Error('Signed in for this tab, but browser persistence was not enabled.');
   key='';say('Signed in. This browser is authorized for up to 24 hours.');
 }
});
bind('join',async(x,f)=>{
 const result=await api('/register',x);f.reset();
 await login(result.credential);const joined=epoch;
 const copy=node('button','Copy your new credential');copy.type='button';
 copy.onclick=()=>action(async()=>{if(joined!==epoch||!key)return;await navigator.clipboard.writeText(key);if(joined!==epoch)return;copy.remove();say('Credential copied. Keep it private.');});
 $('status').append(' ',copy);
});
for(let i=0;i<8;i++){$('avatars').append(new Option('Pattern '+(i+1),String(i)));}
bind('search',async(x)=>{query=String(x.q??'').trim();view='recent';group=0;await list();});
bind('post',async(x,f)=>{
 const payload={title:x.title,body:x.body,community:Number(x.community)};
 if(x.pollOptions.trim())payload.pollOptions=x.pollOptions.trim().split(/\r?\n/).map(line=>line.trim()).filter(Boolean);
 const r=await api('/threads',payload,true);f.reset();await thread(r.id);
});
bind('community',async(x,f)=>{const c=await api('/communities',x,true);f.reset();group=c.id;view='recent';await refreshGroups();await list();});
bind('profile',async(x)=>{await api('/profile',{...x,avatar:Number(x.avatar)});say('Profile saved.');});
bind('revoke',async()=>{await api('/keys/revoke',{});logout();say('Credential revoked.');});
bind('delete',async(x)=>{await api('/account/delete',x);logout();say('Account deleted.');});
$('back').onclick=()=>action(list);
for(const b of $('controls').querySelectorAll('[data-view]'))b.onclick=()=>action(async()=>{view=b.dataset.view;query='';group=0;await list();});
async function refreshGroups(){
 groups=await api('/communities');$('groups').replaceChildren();$('post').elements.community.replaceChildren();
 for(const c of groups){
  $('post').elements.community.append(new Option(c.title,c.id));
  const l=node('li');l.append(btn(c.title,async()=>{group=c.id;view='recent';query='';await list();}));
  if(c.restricted)l.append(node('small',' · Members only','quiet'));
  $('groups').append(l);
 }
}
async function list(){
 const c=groups.find(x=>x.id===group);
 $('feed').replaceChildren();current='';$('back').hidden=true;
 if(view==='notifications'){
  $('feed').append(node('h2','Inbox'));
  const items=await api('/notifications');
  if(!items.length)$('feed').append(node('p','No notifications yet.','quiet'));
  for(const n of items)$('feed').append(btn((n.read?'':'● ')+'@'+n.username+' · '+n.event,async()=>{
   await thread(n.thread);
   if(!n.read)await api('/notifications/read',{id:n.id});
  }));
  return;
 }
 const scopes=['subscriptions','following'];
 const params=new URLSearchParams({sort:scopes.includes(view)||view==='bookmarks'?'recent':view,scope:scopes.includes(view)?view:'all',q:query,community:group});
 if(c){
   $('feed').append(node('h2',c.title));
   if(c.restricted)$('feed').append(node('p','Members only','quiet'));
   $('feed').append(node('p',c.rules,'quiet'),
     btn('Subscribe',async()=>{await api('/subscriptions',{target:c.id,enabled:true});say('Subscribed.');}),
     btn('Unsubscribe',async()=>{await api('/subscriptions',{target:c.id,enabled:false});say('Unsubscribed.');}));
 }else if(query){
   $('feed').append(node('h2','Search results'),btn('Clear search',async()=>{
     query='';group=0;view='recent';$('query').value='';await list();$('query').focus();
   }));
 }else $('feed').append(node('h2',view[0].toUpperCase()+view.slice(1)+' discussions'));
 const rows=await api((view==='bookmarks'?'/bookmarks':'/threads')+'?'+params);
 if(!rows.length){
   if(view==='recent'&&!query&&!group&&!groups.length&&me&&me.scope!=='read'){
     $('feed').append(node('p','No communities yet. Start one around something you’d like to talk about.','quiet'),
       btn('Create your first community',()=>{
         const form=$('community'), disclosure=form.closest('details');
         if(disclosure){disclosure.open=true;form.elements.title.focus();}
       }));
   }else $('feed').append(node('p',query?'No discussions match your search.':'Nothing in this corner yet.','quiet'));
 }
 for(const t of rows){
  const a=node('article',undefined,'card');a.append(node('small','/'+t.slug+' · @'+t.username),btn(t.title,()=>thread(t.id)),node('p',t.body.slice(0,200)),node('small',t.score+' votes · '+t.replies+' replies'));$('feed').append(a);
 }
}
async function thread(id){
 const t=await api('/threads/'+id);current=id;$('feed').replaceChildren();$('back').hidden=false;
 const h=node('article',undefined,'card');h.append(node('small','/'+t.slug+' · '+t.score+' votes'),node('h2',t.title),node('p',t.body,'content'));
 profileButton(h,t.username);
 controls(h,'thread',id,id,t.author);
 h.append(btn('Bookmark',async()=>{await api('/bookmarks',{target:id,enabled:true});say('Bookmarked.');}),btn('Unbookmark',async()=>{await api('/bookmarks',{target:id,enabled:false});say('Removed bookmark.');}));
 if(t.poll)renderPoll(h,id,t.poll);
 h.append(replyForm(id));$('feed').append(h);
 for(const a of t.comments){
   const part=node('article',undefined,'card depth'+a.depth);
   part.append(node('small',a.parent?'↳ Nested reply':'Reply'),node('p',a.body,'content'));profileButton(part,a.username);
   controls(part,'reply',a.id,id,a.author);
   const fold=node('details');fold.append(node('summary','Reply'),replyForm(id,a.id));part.append(fold);$('feed').append(part);
 }
}
function renderPoll(parent,id,poll){
 const form=node('form'), choices=node('fieldset',undefined,'discussion-poll');
 choices.append(node('legend','Discussion poll'));
 const canVote=poll.yourChoice===null&&me.scope!=='read';
 for(const option of poll.options){
   const line=node('label');
   if(canVote){
     const radio=node('input');radio.type='radio';radio.name='choice';radio.value=String(option.choice);radio.required=true;line.append(radio);
   }
   line.append(node('span',option.label+' · '+option.votes+(option.votes===1?' vote':' votes')+(poll.yourChoice===option.choice?' · Your vote':'')));
   choices.append(line);
 }
 if(canVote){
   choices.append(node('small','One vote per account. Your choice cannot be changed.'));
   const submit=node('button','Cast vote');submit.type='submit';choices.append(submit);
   form.addEventListener('submit',e=>{e.preventDefault();action(async()=>{
     const choice=Number(new FormData(form).get('choice'));submit.disabled=true;
     try{await api('/poll-votes',{thread:id,choice});await thread(id);say('Vote recorded.');}
     finally{submit.disabled=false;}
   });});
 }
 form.append(choices);parent.append(form);
}
function profileButton(parent,username){
 parent.append(btn('@'+username,async()=>{
  const p=await api('/profiles/'+username);const card=node('article',undefined,'card');
  card.append(node('span',['◉','◇','✳','◈','✦','✿','◐','⬢'][p.avatar]??'◉','avatar'),node('h2','@'+p.username),node('p',p.bio||'No bio yet.'),node('p',p.interests||'No interests listed.'),node('small',p.reputation+' reputation · '+p.followers+' followers'));
  if(p.id!==me.id)for(const kind of ['follow','mute','block'])for(const enabled of [true,false])card.append(btn((enabled?'':'Undo ')+kind,async()=>{await api('/relations',{target:p.id,kind,enabled});say('Preference saved.');}));
  $('back').hidden=false;$('feed').replaceChildren(card);
 }));
}
function controls(parent,kind,id,discussion,author){
 if(author!==me.id)for(const [label,value] of [['Upvote',1],['Downvote',-1],['Clear vote',0]])parent.append(btn(label,async()=>{await api('/votes',{kind,target:id,value});await thread(discussion);}));
 const detail=node('details');detail.append(node('summary','Report'));
 const form=node('form');const reason=node('input');reason.placeholder='Reason';reason.setAttribute('aria-label','Report reason');reason.required=true;reason.maxLength=500;
 form.append(reason,node('button','Send report'));form.onsubmit=e=>{e.preventDefault();action(async()=>{await api('/reports',{kind,target:id,reason:reason.value});form.reset();say('Report filed.');});};
 detail.append(form);parent.append(detail);
}
function replyForm(id,parent){
 const form=node('form');const t=node('textarea');t.placeholder='Add a reply…';t.setAttribute('aria-label','Reply body');t.required=true;t.maxLength=4000;
 form.append(t,node('button','Send reply'));form.onsubmit=e=>{e.preventDefault();action(async()=>{await api('/replies',{thread:id,parent,body:t.value},true);await thread(id);});};return form;
}

void action(async()=>{
 const capability=await fetch('/healthz',{cache:'no-store'});if(!capability.ok)return;
 const signal=await capability.json();
 hosted=!!signal.browserSessions;
 alphaBrowser=hosted&&signal.alphaBrowser===true;
 if(hosted){$('remember').hidden=alphaBrowser;try{await login('');}catch(e){if(e.message!=='Bearer credential required'&&e.message!=='Credential invalid, expired or suspended')throw e;}}
});

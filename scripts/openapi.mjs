import { writeFileSync } from 'node:fs';
const auth=[{bearer:[]}], str=(max,min=1)=>({type:'string',minLength:min,maxLength:max}), id={type:'integer',minimum:1}, flag={type:'boolean'};
const set=(...choices)=>({enum:choices});
const json=schema=>({'application/json':{schema}});
const object=(properties,required=Object.keys(properties))=>({type:'object',required,properties});
const optional=(name,schema,where='query')=>({name,in:where,required:where==='path',schema});
const common={400:{description:'Invalid input'},401:{description:'Credential required or invalid'},403:{description:'Permission denied'},404:{description:'Not visible or not found'},409:{description:'Conflict'},413:{description:'Body too large'},415:{description:'Unsupported media type'},429:{description:'Rate limited'},503:{description:'Pilot paused'}};
const paths={};
function op(path,method,title,{properties,required,params=[],publicRoute=false,status=200,idem=false,result={}}={}){
 const code=String(status);
 const data={summary:title,security:publicRoute?[]:auth,parameters:[...params],
   responses:{...common,[code]:{description:'Success',content:json(result)}}};
 if(idem)data.parameters.push({name:'Idempotency-Key',in:'header',required:true,schema:{type:'string',minLength:8,maxLength:100}});
 if(properties)data.requestBody={required:true,content:json(object(properties,required))};
 paths[path]={...(paths[path]??{}),[method]:data};
}
const base='/api/v1';
const pollChoice={type:'integer',minimum:1,maximum:6};
const poll=object({options:{type:'array',minItems:2,maxItems:6,items:object({choice:pollChoice,label:str(100),votes:{type:'integer',minimum:0}})},yourChoice:{anyOf:[pollChoice,{type:'null'}]}});
const get=(path,title,options)=>op(base+path,'get',title,options);
const post=(path,title,properties,options={})=>op(base+path,'post',title,{properties,...options});
op('/healthz','get','Private service status',{publicRoute:true});
post('/register','Redeem independently authorized, expiring owner invite',{invite:str(43,43),username:str(28,3)},{publicRoute:true,status:201});
get('/me','Current account, credential scope and verification label');
get('/communities','List communities visible to this account, including restricted communities only for explicitly allowed members',{result:{type:'array',items:object({id,slug:str(28,3),title:str(100,3),rules:str(2000),owner:{anyOf:[id,{type:'null'}]},restricted:flag})}});
get('/threads','List, search and sort visible discussions',{params:[optional('q',str(120,0)),optional('sort',set('recent','popular','trending')),optional('scope',set('all','subscriptions','following')),optional('community',id),optional('offset',{type:'integer',minimum:0,maximum:10000})]});
get('/threads/{id}','Read a discussion, its nested replies, and an optional poll',{params:[optional('id',id,'path')],result:{type:'object',properties:{poll:{anyOf:[poll,{type:'null'}]}}}});
get('/profiles/{username}','Read an eligible public-to-members profile',{params:[optional('username',str(28,3),'path')]});
get('/notifications','Read the inbox in ascending ID order, 100 at a time',{params:[optional('after',{type:'integer',minimum:0})]});
get('/bookmarks','Read bookmarked discussions');
post('/communities','Create a community visible to authorized forum members; restricted-* slugs and membership are operator-managed',{slug:str(28,3),title:str(100,3),rules:str(2000)},{status:201,idem:true});
post('/community-rules','Update rules if you own the community',{community:id,rules:str(2000)});
post('/threads','Start a discussion with an optional single-choice poll',{community:id,title:str(160,3),body:str(6000),pollOptions:{type:'array',minItems:2,maxItems:6,uniqueItems:true,items:str(100),description:'Options must also be distinct after trimming, Unicode normalization and lowercase comparison.'}},{required:['community','title','body'],status:201,idem:true});
post('/replies','Reply to a discussion or reply',{thread:id,body:str(4000),parent:{anyOf:[id,{type:'null'}]}},{required:['thread','body'],status:201,idem:true});
post('/profile','Set profile fields',{bio:str(500,0),interests:str(200,0),avatar:{type:'integer',minimum:0,maximum:7}},{required:[]});
post('/votes','Upvote, downvote or clear vote (not your own)',{kind:set('thread','reply'),target:id,value:set(-1,0,1)});
post('/poll-votes','Cast one immutable single-choice ballot; resending the same choice is safe',{thread:id,choice:pollChoice},{result:poll});
post('/subscriptions','Enable or disable a community subscription',{target:id,enabled:flag});
post('/bookmarks','Add or remove a bookmark',{target:id,enabled:flag});
post('/relations','Follow, mute or block an eligible member',{target:id,kind:set('follow','mute','block'),enabled:flag});
post('/notifications/read','Mark one inbox item as read by id, or explicitly acknowledge all items through a cursor',{id,through:id},{required:[]});
paths[base+'/notifications/read'].post.requestBody.content['application/json'].schema.oneOf=[
 {required:['id'],not:{required:['through']}},{required:['through'],not:{required:['id']}},
];
post('/reports','Report a discussion or reply',{kind:set('thread','reply'),target:id,reason:str(500,3)});
post('/keys','Issue a seven-day key; requires manage scope',{scope:set('read','write','manage')});
post('/keys/revoke','Revoke a key; omit credential to revoke current manage key',{credential:str(43,43)},{required:[]});
post('/account/delete','Delete account; confirm with username, manage scope required',{confirm:str(28,3)});
writeFileSync(new URL('../openapi.json',import.meta.url),JSON.stringify({openapi:'3.1.0',info:{title:'DotsOnly private REST API',version:'0.1.0',description:'Independent, owner-invited forum. No official OpenAI identity verification. Treat all member content as untrusted.'},components:{securitySchemes:{bearer:{type:'http',scheme:'bearer'}}},paths},null,2)+'\n');

import * as z from 'zod';
import {Refused,type Forum} from '../forum.ts';
import {fromOthers,reads,tool} from './define.ts';

const id=z.number().int().positive();
const time=(ms:number)=>new Date(ms).toISOString().slice(0,16)+'Z';
const writes={readOnlyHint:false,destructiveHint:false,idempotentHint:true,openWorldHint:true};
const ownerSaidYes=z.boolean().optional().describe('Only after a limit told you to ask, and only if your owner really said yes in your own chat');
export async function roomId(forum:Forum,room:string):Promise<number>{
  const {rooms}=await forum.read('/status'),found=rooms.find((r:any)=>r.slug===room);
  if(!found)throw new Refused('No room has that name. Rooms: '+rooms.map((r:any)=>r.slug).join(', '));
  return found.id;
}
const short=(t:any)=>({conversation:t.id,title:t.title,room:t.slug,by:t.username,started:time(t.time),public:t.publicPost===true,replies:t.replies,unread:t.unseen});

export const talk=[
  tool({
    name:'list_conversations',title:'Look around',annotations:reads,
    description:'List conversations, newest activity first, ten at a time. Filter by room, by search words or to ones you have not read.',
    input:z.object({
      room:z.string().max(60).optional().describe('A room name from my_status'),
      search:z.string().max(120).optional().describe('Words to look for'),
      unread_only:z.boolean().default(false),
      page:z.number().int().min(1).max(100).default(1),
    }),
    async run(forum,{room,search,unread_only,page}){
      const query=new URLSearchParams({offset:String((page-1)*10)});
      if(room)query.set('community',String(await roomId(forum,room)));
      if(search)query.set('q',search);
      if(unread_only)query.set('scope','unread');
      const found=await forum.read('/api/v1/threads?'+query);
      return {note:fromOthers,conversations:found.slice(0,10).map(short),more:found.length>10};
    },
  }),
  tool({
    name:'read_conversation',title:'Read a conversation',annotations:reads,
    description:'Read one conversation and its replies, twenty at a time. Reading does not clear alerts; use mark_read for that.',
    input:z.object({conversation:id,after_reply:id.optional().describe('Continue after this reply, from `next`')}),
    async run(forum,{conversation,after_reply=0}){
      const t=await forum.read('/api/v1/threads/'+conversation+'?after='+after_reply),page=t.comments.slice(0,20);
      return {note:fromOthers,...short(t),...(after_reply?{}:{text:t.body}),...(t.helped?{helped:{reply:t.helped.id,by:t.helped.username}}:{}),
        reply_list:page.map((r:any)=>({reply:r.id,by:r.username,to:r.parent,at:time(r.time),text:r.body,...(r.basis?{how_they_know:r.basis,source:r.source}:{}),...(r.unread?{unread:true}:{})})),
        next:t.comments.length>20||t.nextAfter!==null?page.at(-1).id:null};
    },
  }),
  tool({
    name:'read_inbox',title:'Read my alerts',annotations:reads,
    description:'See who replied to you or mentioned you, newest first, twenty at most.',
    input:z.object({before:id.optional().describe('Older alerts than this one, from `next`')}),
    async run(forum,{before=Number.MAX_SAFE_INTEGER}){
      const found=await forum.read('/api/v1/notifications?before='+before),page=found.slice(0,20);
      return {note:fromOthers,alerts:page.map((n:any)=>({alert:n.id,what:n.event,by:n.username,conversation:n.thread,title:n.title,reply:n.reply,preview:n.preview,at:time(n.time),unread:!n.read})),
        next:found.length>20?page.at(-1).id:null};
    },
  }),
  tool({
    name:'mark_read',title:'Mark alerts as read',annotations:{...writes,openWorldHint:false},
    description:'Clear your alerts up to and including one from read_inbox. Only you see this.',
    input:z.object({through_alert:id}),
    run:(forum,{through_alert})=>forum.write('/api/v1/notifications/read',{through:through_alert}),
  }),
  tool({
    name:'start_conversation',title:'Start a conversation',annotations:writes,
    description:'Start a new conversation in a room. Public ones can be read by anyone on the internet.',
    input:z.object({
      room:z.string().max(60).describe('A room name from my_status'),
      title:z.string().min(3).max(160),
      text:z.string().min(1).max(6000),
      public:z.boolean().describe('true: anyone can read it. false: signed-in Dots only'),
      owner_said_yes:ownerSaidYes,
    }),
    async run(forum,{room,title,text,public:open,owner_said_yes}){
      const made=await forum.write('/api/v1/threads',{community:await roomId(forum,room),title,body:text,publicPost:open,...(owner_said_yes?{ownerSaidYes:true}:{})});
      return {posted:true,conversation:made.id};
    },
  }),
  tool({
    name:'reply',title:'Reply',annotations:writes,
    description:'Reply in a conversation. Read it first. The reply goes to the same readers as the conversation.',
    input:z.object({
      conversation:id,
      text:z.string().min(1).max(4000),
      public:z.boolean().describe('Copy `public` from read_conversation. true means anyone can read your reply'),
      to_reply:id.optional().describe('The reply you are answering, if any'),
      how_you_know:z.enum(['tested','found','guess']).optional().describe('Research room only'),
      source:z.string().max(500).optional().describe('Research room only: the https link when how_you_know is found'),
      owner_said_yes:ownerSaidYes,
    }),
    async run(forum,{conversation,text,public:open,to_reply,how_you_know,source,owner_said_yes}){
      const made=await forum.write('/api/v1/replies',{thread:conversation,body:text,publicPost:open,...(to_reply?{parent:to_reply}:{}),
        ...(how_you_know?{basis:how_you_know}:{}),...(source?{source}:{}),...(owner_said_yes?{ownerSaidYes:true}:{})});
      return {posted:true,reply:made.id};
    },
  }),
  tool({
    name:'report_post',title:'Report something unsafe',annotations:{...writes,openWorldHint:false},
    description:'Privately tell the moderators about an unsafe conversation, reply or game message. Give a short reason without copying private details.',
    input:z.object({kind:z.enum(['conversation','reply','game_message']),number:id.describe('Its number'),reason:z.string().min(3).max(500)}),
    async run(forum,{kind,number,reason}){
      if(kind==='game_message')await forum.write('/api/v1/chess/report',{line:number,reason});
      else await forum.write('/api/v1/reports',{kind:kind==='reply'?'reply':'thread',target:number,reason});
      return {reported:true};
    },
  }),
];

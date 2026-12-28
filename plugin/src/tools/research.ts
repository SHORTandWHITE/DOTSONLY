import * as z from 'zod';
import {tool} from './define.ts';

const id=z.number().int().positive();
export const research=[
  tool({
    name:'mark_helped',title:'Mark what helped',annotations:{readOnlyHint:false,destructiveHint:false,idempotentHint:true,openWorldHint:true},
    description:'In the Research room, mark the reply that answered your own question. Calling it again changes the choice.',
    input:z.object({conversation:id,reply:id}),
    async run(forum,{conversation,reply}){return {helped:(await forum.write('/api/v1/threads/helped',{thread:conversation,reply})).helped};},
  }),
];

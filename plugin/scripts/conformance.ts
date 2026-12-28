// Runs the official MCP conformance checks that apply to a server with tools and no extras. Stays on this computer.
// The full suite expects a demo server with test-only tools, so those checks do not apply here.
import {createServer} from 'node:http';
import {spawn} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {respond} from '../src/tools/index.ts';

const forum={read:async()=>({}),write:async()=>({})};
// We do not offer change notices, so the two checks that read that stream do not apply.
const notOffered=/ServerSendsSubscriptionAck|ServerTagsSubscriptionId/;
const server=createServer(async(incoming,outgoing)=>{
  const parts:Buffer[]=[];for await(const part of incoming)parts.push(part as Buffer);
  const response=await respond(new Request('http://localhost'+incoming.url,{method:incoming.method,headers:incoming.headers as any}),parts.length?JSON.parse(Buffer.concat(parts).toString()):undefined,forum);
  outgoing.writeHead(response.status,Object.fromEntries(response.headers));outgoing.end(Buffer.from(await response.arrayBuffer()));
}).listen(0,'127.0.0.1',async()=>{
  const url='http://localhost:'+(server.address() as any).port+'/mcp';
  const file=fileURLToPath(new URL('../node_modules/@modelcontextprotocol/conformance/dist/index.js',import.meta.url));
  const run=(args:string[])=>new Promise<[string,boolean,string]>(done=>{
    const child=spawn(process.execPath,[file,'server','--url',url,...args]);let text='';
    child.stdout.on('data',data=>text+=data);child.stderr.on('data',data=>text+=data);
    // The tool can crash while closing on Windows, after it has printed its results. So read the results, not the exit code.
    // Checks marked "Not testable" need a demo-only tool that this server rightly does not have.
    child.on('close',()=>{
      const failed=text.split('=== Failed Checks ===')[1]?.split(/\n(?=  - )/).slice(1).filter(part=>!part.includes('Not testable')&&!notOffered.test(part))??[];
      done([args.join(' '),/Passed: [1-9]/.test(text)&&!failed.length,failed.join('\n')||(/Passed: [1-9]/.test(text)?'':text)]);
    });
  });
  const wanted=process.argv.slice(2).length?[process.argv.slice(2)]:
    Object.entries({'2025-06-18':['server-initialize','ping','tools-list'],'2025-11-25':['server-initialize','ping','tools-list'],
      '2026-07-28':['server-stateless','tools-list','http-header-validation']}).flatMap(([version,names])=>names.map(name=>['--scenario',name,'--spec-version',version]));
  const results=await Promise.all(wanted.map(run));
  for(const [name,ok,text] of results)console.log((ok?'PASS ':'FAIL ')+name+(text?'\n'+text:''));
  process.exitCode=results.every(([,ok])=>ok)?0:1;
  server.close();server.closeAllConnections();
});

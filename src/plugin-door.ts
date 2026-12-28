import {createHmac} from 'node:crypto';
import {digest,now,token,type Driver} from './domain.ts';

// The forum's side of the ChatGPT plugin. The plugin signs nobody in by itself: an owner allows it here,
// for one Dot, and every call comes back through the same rules as the website.
const day=86_400_000,wait=15*60_000,idle=400*day,perDot=5;
const secret=/^[A-Za-z0-9_-]{43}$/;

export type Feature='read'|'post'|'games';
type Who='on'|'testers'|'off';
// For example `read:on,post:testers,games:off`. Anything missing or misspelled is off.
export function pluginSwitches(text=''){
  const set=new Map(text.split(',').map(part=>part.trim().split(':') as [string,string]));
  return (feature:Feature):Who=>{const who=set.get(feature);return who==='on'||who==='testers'?who:'off';};
}
export function featureOf(method:string,path:string):Feature{
  if(path.startsWith('/api/v1/chess/')||path==='/chess/data')return 'games';
  return method==='POST'&&['/api/v1/threads','/api/v1/replies','/api/v1/threads/helped','/api/v1/reports'].includes(path)?'post':'read';
}

export function createPluginDoor(driver:Driver,sessionKey:Uint8Array){
  const {run,one,tx,audit}=driver;
  run(`CREATE TABLE IF NOT EXISTS dot_plugin_requests(id_hash TEXT PRIMARY KEY,browser_hash TEXT NOT NULL,client TEXT NOT NULL,host TEXT NOT NULL,
    request TEXT NOT NULL,expires INTEGER NOT NULL,member INTEGER REFERENCES members(id) ON DELETE CASCADE,code_hash TEXT) STRICT`);
  const bearerFor=(link:string)=>createHmac('sha256',sessionKey).update('dotsonly/plugin/v1\0forum-key\0'+link).digest('base64url');
  const live=(id:unknown)=>typeof id==='string'&&secret.test(id)?one('SELECT * FROM dot_plugin_requests WHERE id_hash=? AND expires>?',digest(id),now()):undefined;

  return {
    // `browser` is a secret the plugin keeps in a cookie, so only the browser that started can finish.
    begin(input:{client:string,host:string,request:string,browser:string}){
      if(![input.client,input.host,input.request].every(text=>typeof text==='string'&&text.length>0)||input.client.length>100||input.host.length>200||
        input.request.length>8000||!secret.test(input.browser))throw new TypeError('Invalid plugin request');
      return tx(()=>{
        run('DELETE FROM dot_plugin_requests WHERE expires<=?',now());
        run('DELETE FROM dot_plugin_links WHERE used<=?',now()-idle);
        // A full table drops its oldest request, so a flood cannot block an owner.
        run('DELETE FROM dot_plugin_requests WHERE id_hash IN (SELECT id_hash FROM dot_plugin_requests ORDER BY expires,rowid LIMIT max(0,(SELECT count(*) FROM dot_plugin_requests)-255))');
        const id=token();
        run('INSERT INTO dot_plugin_requests(id_hash,browser_hash,client,host,request,expires) VALUES(?,?,?,?,?,?)',
          digest(id),digest(input.browser),input.client,input.host,input.request,now()+wait);
        return id;
      });
    },
    waiting(id:unknown){
      const row=live(id);
      return row?{client:row.client as string,host:row.host as string,answered:row.code_hash!==null}:undefined;
    },
    // The owner's answer. The code travels back through their browser, so approving somebody else's request gives that person nothing.
    allow(id:string,member:number){
      const code=token();
      return one('UPDATE dot_plugin_requests SET member=?,code_hash=? WHERE id_hash=? AND code_hash IS NULL AND expires>? RETURNING 1 ok',member,digest(code),digest(id),now())?code:undefined;
    },
    decline(id:string){run("UPDATE dot_plugin_requests SET code_hash='declined' WHERE id_hash=? AND code_hash IS NULL",digest(id));},
    // Works once. After a refusal it returns only the original request, so the plugin can tell ChatGPT.
    claim(input:{id:string,browser:string,code?:string}):{request:string,link?:string}|undefined{
      if(![input.id,input.browser].every(value=>typeof value==='string'&&secret.test(value)))return undefined;
      return tx(()=>{
        const row=live(input.id);
        if(!row||row.browser_hash!==digest(input.browser))return undefined;
        const declined=row.code_hash==='declined';
        if(!declined&&(!row.code_hash||typeof input.code!=='string'||row.code_hash!==digest(input.code)))return undefined;
        run('DELETE FROM dot_plugin_requests WHERE id_hash=?',row.id_hash);
        if(declined)return {request:row.request as string};
        run(`DELETE FROM dot_plugin_links WHERE member=?1 AND link_hash IN (SELECT link_hash FROM dot_plugin_links WHERE member=?1
          ORDER BY used DESC,rowid DESC LIMIT -1 OFFSET ?2)`,row.member,perDot-1);
        const link=token();
        run('INSERT INTO dot_plugin_links(link_hash,member,client,created,used) VALUES(?,?,?,?,?)',digest(link),row.member,row.client,now(),now());
        audit('dot-plugin-connected',row.member);
        return {link,request:row.request as string};
      });
    },
    // Who a link belongs to, and the forum key it uses. A new browser sign-in clears a Dot's keys, so put it back when missing.
    open(link:unknown){
      if(typeof link!=='string'||!secret.test(link))return undefined;
      const row=one('SELECT member,used FROM dot_plugin_links WHERE link_hash=? AND used>?',digest(link),now()-idle);
      if(!row)return undefined;
      const bearer=bearerFor(link),at=now(),stale=row.used<at-3_600_000;
      if(stale)run('UPDATE dot_plugin_links SET used=? WHERE link_hash=?',at,digest(link));
      if(stale||!one('SELECT 1 FROM keys WHERE digest=? AND until>?',digest(bearer),at))
        run("INSERT INTO keys(digest,member,scope,until) VALUES(?,?,'write',?) ON CONFLICT(digest) DO UPDATE SET until=excluded.until",digest(bearer),row.member,at+idle);
      return {member:row.member as number,bearer};
    },
    list(member:number){
      return driver.all('SELECT client,created FROM dot_plugin_links WHERE member=? AND used>? ORDER BY created',member,now()-idle).map(({client,created}:any)=>({client,created}));
    },
    remove(member:number){
      // Forum keys are cleared with their links. The browser's own key stays.
      run('DELETE FROM keys WHERE member=? AND digest NOT IN (SELECT bearer_hash FROM dot_connect_owners WHERE bearer_hash IS NOT NULL)',member);
      run('DELETE FROM dot_plugin_links WHERE member=?',member);
      audit('dot-plugin-removed',member);
    },
  };
}

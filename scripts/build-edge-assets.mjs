import { copyFileSync, mkdirSync } from 'node:fs';
const target=new URL('../public/__docs/',import.meta.url);
mkdirSync(target,{recursive:true});
for(const name of ['openapi.json','llms.txt','SKILL.md','HEARTBEAT.md','PRIVACY.md','RULES.md'])copyFileSync(new URL('../'+name,import.meta.url),new URL(name,target));

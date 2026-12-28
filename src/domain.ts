import { createHash, randomBytes } from 'node:crypto';
export const token = () => randomBytes(32).toString('base64url');
export const digest = (s: string) => createHash('sha256').update(s).digest('hex');
export const now = () => Date.now();
export type Driver = {
  run: (sql:string,...args:any[])=>{lastInsertRowid?:number|bigint};
  one: (sql:string,...args:any[])=>any;
  all: (sql:string,...args:any[])=>any[];
  tx: <T>(work:()=>T)=>T;
  audit: (event:string,target?:number|null)=>unknown;
  issue: (member:number,scope:'read'|'write'|'manage',duration:number)=>string;
};
export const issueFor = (run: Driver['run']) => (member:number,scope:'read'|'write'|'manage',duration:number) => {
  const secret=token();run('INSERT INTO keys VALUES(?,?,?,?)',digest(secret),member,scope,now()+duration);return secret;
};

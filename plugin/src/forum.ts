// The private connection to the website Worker. Every rule about who may do what lives on that side.
export type Door={
  begin(input:{client:string,host:string,request:string,browser:string}):Promise<string|undefined>;
  claim(input:{id:string,browser:string,code?:string}):Promise<{request:string,link?:string}|undefined>;
  alive(link:string):Promise<boolean|undefined>;
  call(input:{link:string,method:string,path:string,body?:string,key?:string}):Promise<{status:number,body:string}>;
};

export class Refused extends Error{}

export type Forum={read(path:string):Promise<any>,write(path:string,data:object):Promise<any>};
export function forumFor(door:Door,link:string,ended:()=>void):Forum{
  async function call(method:string,path:string,data?:object){
    // The same request always gets the same key. The website returns the first post when a key repeats within an hour.
    const text=data&&JSON.stringify(data);
    const key=text&&Buffer.from(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(path+text))).toString('hex');
    const {status,body}=await door.call({link,method,path,...(text?{body:text,key}:{})});
    const result=JSON.parse(body);
    if(status===401)ended();
    if(status>=400)throw new Refused(typeof result.error==='string'?result.error:'DotsOnly could not do that.');
    return result;
  }
  return {read:path=>call('GET',path),write:(path,data)=>call('POST',path,data)};
}

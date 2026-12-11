export class ApiError extends Error { constructor(public status:number,message:string){super(message);} }
export class Api {
  constructor(public url:string,private token:string){}
  request<T>(path:string,body?:unknown):Promise<T>{return this.requestMethod<T>(path,body===undefined?'GET':'POST',body);}
  async requestMethod<T>(path:string,method:string,body?:unknown):Promise<T>{
    const abort=new AbortController();const timer=setTimeout(()=>abort.abort(),45000);
    try{const response=await fetch(`${this.url}${path}`,{method,credentials:'omit',headers:{Accept:'application/json','Content-Type':'application/json',...(this.token?{Authorization:`Bearer ${this.token}`}:{})},body:body===undefined?undefined:JSON.stringify(body),signal:abort.signal});
      const data=await response.json().catch(()=>({}));if(!response.ok)throw new ApiError(response.status,typeof data.detail==='string'?data.detail:typeof data.error?.message==='string'?data.error.message:`Host returned ${response.status}`);return data as T;
    }finally{clearTimeout(timer);}
  }
  socketUrl(){return `${this.url.replace(/^http/,'ws')}/ws?token=${encodeURIComponent(this.token)}`;}
  image(path:string):{uri:string;headers:Record<string,string>}{
    if(/^https?:|^data:|^file:/.test(path))return {uri:path,headers:{}};
    return {uri:`${this.url}/api/local-image?path=${encodeURIComponent(path)}`,headers:{Authorization:`Bearer ${this.token}`}};
  }
  reachableUrl(value:string){const url=new URL(value);if(['localhost','127.0.0.1','0.0.0.0'].includes(url.hostname))url.hostname=new URL(this.url).hostname;return url.toString();}
}
export function parseHost(input:string):{url:string;token?:string}{
  let raw=input.trim();if(raw.startsWith('codexremote://')){const deep=new URL(raw);raw=deep.searchParams.get('url')??'';const token=deep.searchParams.get('pair');const parsed=parseHost(raw);return{...parsed,token:token??parsed.token};}
  const parsed=new URL(raw);if(!['http:','https:'].includes(parsed.protocol)||parsed.username||parsed.password)throw new Error('Enter the desktop host http:// or https:// address.');
  if(parsed.pathname!=='/'&&parsed.pathname!=='')throw new Error('Use the host root address, without an API path.');return {url:parsed.origin,token:parsed.searchParams.get('pair')??undefined};
}

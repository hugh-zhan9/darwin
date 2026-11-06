import { spawn } from 'node:child_process';
import { isAbsolute } from 'node:path';
/** Bounded argv-only subprocess. Never retain raw stderr/headers in diagnostics. */
export function sourceCli(path,args,{timeoutMs=15000,maxBytes=1048576,signal,env=process.env,json=true,cwd,onSpawn}={}) {
  return new Promise((resolve,reject)=>{
    const fail=code=>Object.assign(new Error(`来源 CLI ${code}。`),{code});
    if(!isAbsolute(path)||!Array.isArray(args)||args.some(a=>typeof a!=='string'||a.includes('\0')))return reject(fail('arguments'));
    if(signal?.aborted)return reject(fail('cancelled'));
    let child,output=[],bytes=0,error,done=false;
    try{child=spawn(path,args,{shell:false,detached:process.platform!=='win32',stdio:['ignore','pipe','pipe'],env,cwd});}catch{return reject(fail('spawn'));}
    const stop=code=>{if(done)return;error??=fail(code);try{if(process.platform!=='win32'&&child.pid)process.kill(-child.pid,'SIGKILL');else child.kill('SIGKILL');}catch{}child.stdout.destroy();child.stderr.destroy();finish(null);};
    const cancel=()=>stop('cancelled'),timer=setTimeout(()=>stop('timeout'),timeoutMs);
    signal?.addEventListener('abort',cancel,{once:true});
    const collect=(chunk,keep)=>{bytes+=chunk.length;if(bytes>maxBytes)stop('output_limit');else if(keep)output.push(chunk);};
    child.stdout.on('data',c=>collect(c,true));child.stderr.on('data',c=>collect(c,false));
    const finish=(code)=>{if(done)return;done=true;clearTimeout(timer);signal?.removeEventListener('abort',cancel);if(error)return reject(error);if(code!==0)return reject(Object.assign(fail('exit'),{exitCode:code}));const text=Buffer.concat(output).toString('utf8');if(!json)return resolve(text);try{resolve(JSON.parse(text));}catch{reject(fail('json'));}};
    child.once('spawn',()=>{try{onSpawn?.(child.pid);}catch{stop('observer');}});
    child.on('error',()=>{error=fail('spawn');finish(null);});child.on('close',finish);
  });
}

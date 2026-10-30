import test from 'node:test';
import assert from 'node:assert/strict';
import { sourceCli } from '../src/sources/cli.mjs';
test('argv is literal and JSON structured',async()=>{assert.deepEqual(await sourceCli(process.execPath,['-e','console.log(JSON.stringify(process.argv.slice(1)))','--','$(touch bad)']),['$(touch bad)']);});
test('failure diagnostics never contain process output',async()=>{for(const [script,options,code] of [['console.error("secret");process.exit(7)',{},'exit'],['setInterval(()=>{},100)',{timeoutMs:20},'timeout'],['console.log("x".repeat(100))',{maxBytes:10},'output_limit'],['console.log("secret")',{},'json']])await assert.rejects(sourceCli(process.execPath,['-e',script],options),e=>e.code===code&&!e.message.includes('secret'));});
test('cancellation is bounded',async()=>{const c=new AbortController();c.abort();await assert.rejects(sourceCli(process.execPath,['-e','setInterval(()=>{},100)'],{signal:c.signal}),e=>e.code==='cancelled');});
test('timeout terminates the owned wrapper process group and inherited pipes',async t=>{
 const {mkdtempSync,readFileSync,rmSync}=await import('node:fs'),{tmpdir}=await import('node:os'),{join}=await import('node:path');const dir=mkdtempSync(join(tmpdir(),'source-tree-')),pidFile=join(dir,'child.pid');t.after(()=>{try{const pid=Number(readFileSync(pidFile,'utf8'));if(Number.isSafeInteger(pid)&&pid>0)process.kill(pid,'SIGKILL');}catch{}rmSync(dir,{recursive:true,force:true});});
 const script='const {spawn}=require("node:child_process");const fs=require("node:fs");const c=spawn(process.execPath,["-e","setInterval(()=>{},1000)"],{stdio:["ignore",process.stdout,process.stderr]});fs.writeFileSync(process.argv[1],String(c.pid));setInterval(()=>{},1000);';
 const started=Date.now();await assert.rejects(sourceCli(process.execPath,['-e',script,pidFile],{timeoutMs:300}),{code:'timeout'});assert.ok(Date.now()-started<2000);const pid=Number(readFileSync(pidFile,'utf8'));let ended=false;for(let i=0;i<20;i++){try{process.kill(pid,0);}catch(e){if(e.code==='ESRCH'){ended=true;break;}}await new Promise(resolve=>setTimeout(resolve,25));}assert.ok(ended,'owned child must be terminated');
});

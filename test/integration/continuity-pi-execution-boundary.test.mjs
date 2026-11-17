// Real locked SDK experiment: the public BashOperations extension point exposes
// the shell lifetime, not an authoritative descendant-closure event.
import test from 'node:test';
import assert from 'node:assert/strict';
import {createBashTool} from '@earendil-works/pi-coding-agent';
import {spawn, execFileSync} from 'node:child_process';
import {mkdtempSync, writeFileSync, readFileSync, existsSync, rmSync} from 'node:fs';
import {join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
const quote = value => "'" + value.replaceAll("'", "'\\''") + "'";
async function until(fn) { for(let i=0;i<200;i++){if(await fn())return;await delay(10);}throw Error('fixture did not settle'); }
function absent(pid) { try{process.kill(-pid,0);return false;}catch(e){if(e.code==='ESRCH')return true;throw e;} }
function shellOperations(records) {
 return {exec(command,cwd,{onData}) { return new Promise((resolve,reject)=>{
  const child=spawn('/bin/bash',['-c',command],{cwd,detached:true,stdio:['ignore','pipe','pipe']});
  const record={pid:child.pid};records.push(record);
  child.stdout.on('data',onData);child.stderr.on('data',onData);
  child.once('error',reject);child.once('close',(code,signal)=>{Object.assign(record,{code,signal});resolve({exitCode:code});});
 }); }};
}
test('real Pi BashOperations finite shell closes its process group', {timeout:10000}, async t=>{
 const root=mkdtempSync('/tmp/darwin-p005-finite-'),records=[];t.after(()=>rmSync(root,{recursive:true,force:true}));
 const tool=createBashTool(root,{operations:shellOperations(records)});
 const result=await tool.execute('finite',{command:'printf FINITE_DONE'});
 assert.match(JSON.stringify(result),/FINITE_DONE/);assert.equal(records[0].code,0);
 await until(()=>absent(records[0].pid));
 t.diagnostic(JSON.stringify({shellExit:0,processGroupAbsent:true,scenario:'finite'}));
});
test('real Pi BashOperations process-group closure does not prove escaped descendant closure', {timeout:10000}, async t=>{
 const root=mkdtempSync('/tmp/darwin-p005-escaped-'),records=[],pidFile=join(root,'child.json'),childFile=join(root,'child.mjs'),launcher=join(root,'launcher.mjs');
 writeFileSync(childFile,`import{writeFileSync}from'node:fs';writeFileSync(${JSON.stringify(pidFile)},JSON.stringify({pid:process.pid,ppid:process.ppid}));setTimeout(()=>process.exit(0),5000);`);
 writeFileSync(launcher,`import{spawn}from'node:child_process';const c=spawn(${JSON.stringify(process.execPath)},[${JSON.stringify(childFile)}],{detached:true,stdio:'ignore'});c.unref();`);
 // No process is force-killed. The exact generated child has a five-second
 // lifetime; the fixture waits for it before removing its temporary files.
 t.after(async()=>{if(existsSync(pidFile)){const {pid}=JSON.parse(readFileSync(pidFile));for(let i=0;i<600;i++){try{process.kill(pid,0);}catch(e){if(e.code==='ESRCH')break;throw e;}await delay(10);}}rmSync(root,{recursive:true,force:true});});
 const tool=createBashTool(root,{operations:shellOperations(records)});
 const result=await tool.execute('escaped',{command:`${quote(process.execPath)} ${quote(launcher)}; printf SHELL_DONE`});
 assert.match(JSON.stringify(result),/SHELL_DONE/);assert.equal(records[0].code,0);
 await until(()=>existsSync(pidFile));await until(()=>absent(records[0].pid));
 const {pid}=JSON.parse(readFileSync(pidFile));assert.doesNotThrow(()=>process.kill(pid,0));
 const identity=execFileSync('/bin/ps',['-p',String(pid),'-o','pid=,ppid=,pgid=,command='],{encoding:'utf8'}).trim();
 assert.ok(identity.includes(childFile));const [observedPid,ppid,pgid]=identity.split(/\s+/).map(Number);
 assert.equal(observedPid,pid);assert.equal(pgid,pid);assert.notEqual(pgid,records[0].pid);
 t.diagnostic(JSON.stringify({shellExit:0,processGroupAbsent:true,escapedChildAlive:true,reparented:ppid===1,scenario:'escaped',safeEndProof:false}));
});

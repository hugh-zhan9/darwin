import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdirSync,mkdtempSync,readFileSync,readdirSync,realpathSync,rmSync,symlinkSync,linkSync,statSync,appendFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {spawnSync} from 'node:child_process';
import {join} from 'node:path';
import {createChatDiagnosticLog,readChatDiagnosticLogs} from '../src/darwin-chat-log.mjs';

function fixture(t) {
  const root=realpathSync(mkdtempSync(join(tmpdir(),'darwin-diagnostic-')));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const directory=join(root,'logs'), warnings=[];
  let time=1_800_000_000_000;
  const logger=opts=>createChatDiagnosticLog({directory,clock:()=>time++,onWarning:text=>warnings.push(text),...opts});
  const query=opts=>readChatDiagnosticLogs({directory,...opts});
  return {root,directory,warnings,logger,query,jump:ms=>{time+=ms;}};
}
test('writes private allowlisted lifecycle and timing, never raw payloads or unknown enum strings',t=>{
  const f=fixture(t), log=f.logger(), sessionId=randomUUID(), turnId=randomUUID();
  assert.equal(log.event('cli-start',{phase:'startup'}),true);
  assert.equal(log.event('payload',{}),false);
  log.event('model-end',{sessionId,turnId,phase:'model',outcome:'error',durationMs:42.7,errorCode:'model_timeout',
    prompt:'secret-prompt-marker',error:new Error('secret-error-marker'),url:'secret-url-marker',output:'secret-output-marker'});
  log.event('command',{sessionId,command:'/logs'});
  log.event('command',{sessionId,command:'/private-arg-marker',phase:'private-phase-marker'});
  log.close();
  assert.equal(f.warnings.length,0);
  assert.equal(statSync(f.directory).mode&0o777,0o700);
  const [path]=readdirSync(f.directory);
  const file=join(f.directory,path);
  assert.equal(statSync(file).mode&0o777,0o600);
  assert.doesNotMatch(readFileSync(file,'utf8'),/secret-|private-/);
  const rows=f.query({sessionId,runId:log.runId,limit:3});
  assert.deepEqual(rows.map(r=>r.event),['model-end','command','command']);
  assert.equal(rows[0].durationMs,43);
  assert.equal(rows[0].errorCode,'model_timeout');
  assert.equal(rows[0].turnId,turnId);
  assert.equal(rows[1].command,'/logs');
  assert.equal(rows[2].command,undefined);
  assert.equal(f.query({runId:log.runId,limit:1})[0].event,'command');
  assert.throws(()=>f.query({runId:'../escape'}),/参数/);
  assert.throws(()=>f.query({limit:201}),/参数/);
});

test('rotation retains recent segments, run retention protects live writers, and recent reads handle interleaving',t=>{
  const f=fixture(t), live=f.logger({maxRuns:2,maxBytes:512}), short=f.logger({maxRuns:2,maxBytes:512});
  live.event('turn-start');
  short.event('cli-start');short.close();
  for(let i=0;i<25;i++)live.event('model-end',{durationMs:i});
  assert.equal(f.query({limit:1})[0].durationMs,24);
  const next=f.logger({maxRuns:2,maxBytes:512});next.event('cli-ready');next.close();
  assert.equal(f.query({runId:live.runId,limit:1})[0].durationMs,24);
  assert.ok(readdirSync(f.directory).filter(x=>x.includes(live.runId)).length<=2);
  live.close();
  const retained=readdirSync(f.directory);
  assert.ok(retained.every(x=>statSync(join(f.directory,x)).size<=512));
  assert.deepEqual(f.query({runId:short.runId}),[]);
});

test('rejects symlink directories, unsafe mode and linked files without writing through them, warns once only',t=>{
  const f=fixture(t), real=join(f.root,'real');
  mkdirSync(real,{mode:0o700});
  symlinkSync(real,f.directory,'dir');
  const disabled=f.logger();
  assert.equal(disabled.event('cli-start'),false);disabled.close();
  assert.equal(f.warnings.length,1);
  assert.deepEqual(readdirSync(real),[]);
  assert.throws(()=>f.query(),/私有目录/);
  mkdirSync(join(f.root,'loose'),{mode:0o755});
  assert.equal(f.logger({directory:join(f.root,'loose')}).event('cli-start'),false);
  assert.equal(f.warnings.length,2);

  const log=f.logger({directory:real});log.event('cli-start');
  const [existing]=readdirSync(real);
  const path=join(real,existing), hard=join(f.root,'hard');
  linkSync(path,hard);
  const before=readFileSync(hard,'utf8');
  assert.equal(log.event('cli-error'),false);log.close();
  assert.equal(readFileSync(hard,'utf8'),before);
  assert.equal(f.warnings.length,3);
  assert.deepEqual(f.query({directory:real}),[]);
});

test('read ignores damaged trailing records and sanitizes complete stored rows again',t=>{
  const f=fixture(t), log=f.logger();
  log.event('cli-start');
  log.close();
  const [file]=readdirSync(f.directory);
  appendFileSync(join(f.directory,file),JSON.stringify({v:1,ts:'2027-01-15T00:00:00.000Z',runId:log.runId,event:'cli-error',
    errorMessage:'UNSAFE_PLAINTEXT',errorCode:'RAW_INVALID_CODE'})+'\n{"event":"cli-exit"');
  const rows=f.query({runId:log.runId});
  assert.equal(rows.length,2);
  assert.doesNotMatch(JSON.stringify(rows),/UNSAFE|RAW_INVALID|cli-exit/);
});

test('missing log directory is a read-only empty result and expired closed records are pruned',t=>{
  const f=fixture(t);
  assert.deepEqual(f.query(),[]);
  assert.deepEqual(readdirSync(f.root),[]);
  const prior=f.logger();prior.event('cli-start');prior.close();
  f.jump(7*86_400_000);
  const next=f.logger();next.event('cli-start');next.close();
  assert.deepEqual(f.query({runId:prior.runId}),[]);
  assert.equal(f.query({runId:next.runId}).length,1);
});

test('a default log works in an aliased HOME but never follows a .darwin symlink',t=>{
  const f=fixture(t), home=join(f.root,'home'), alias=join(f.root,'home-alias'), other=join(f.root,'unrelated');
  mkdirSync(home,{mode:0o700});
  mkdirSync(other,{mode:0o700});
  symlinkSync(home,alias,'dir');
  const moduleUrl=new URL('../src/darwin-chat-log.mjs',import.meta.url).href;
  function run(){
    return spawnSync(process.execPath,['--input-type=module','-e',`
      import {createChatDiagnosticLog,readChatDiagnosticLogs} from ${JSON.stringify(moduleUrl)};
      const log=createChatDiagnosticLog();
      const written=log.event('cli-start');
      log.close();
      if(!written) process.exit(3);
      process.stdout.write(JSON.stringify(readChatDiagnosticLogs({runId:log.runId})));
    `],{env:{...process.env,HOME:alias},encoding:'utf8',timeout:5000});
  }
  const good=run();
  assert.equal(good.status,0,good.stderr);
  assert.equal(JSON.parse(good.stdout)[0].event,'cli-start');
  rmSync(join(home,'.darwin'),{recursive:true});
  symlinkSync(other,join(home,'.darwin'),'dir');
  const refused=run();
  assert.equal(refused.status,3,refused.stderr);
  assert.deepEqual(readdirSync(other),[]);
});

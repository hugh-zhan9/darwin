import test from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync,spawnSync} from 'node:child_process';
import {mkdirSync,mkdtempSync,readFileSync,realpathSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import fs from 'node:fs';
import {syncBuiltinESMExports} from 'node:module';
import {RepairGoalDriver} from '../src/darwin-continuity-repair.mjs';
import {trackedProjectDigest,useProjectTool} from '../src/darwin-chat-tools.mjs';
import {ContinuityStore} from '../src/darwin-continuity.mjs';

const path='flags.json', pointer='/flags/enabled';
const prior='{"flags":{"enabled":false,"untouched":true}}\n', desired=prior.replace('false','true');
const bin=fileURLToPath(new URL('../bin/darwin.mjs',import.meta.url));
function fixture(t){
  const dir=realpathSync(mkdtempSync(join(tmpdir(),'darwin-repair-')));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const main=join(dir,'main'),root=join(dir,'linked'),stateDir=join(dir,'state'),config=join(dir,'config.json');
  mkdirSync(main);mkdirSync(stateDir);
  const git=(...args)=>execFileSync('/usr/bin/git',['-C',main,...args],{stdio:'ignore'});
  git('init','-q');writeFileSync(join(main,path),prior);git('add',path);
  git('-c','user.name=Fixture','-c','user.email=fixture@example.test','commit','-qm','fixture');
  git('worktree','add','--detach',root);
  writeFileSync(config,JSON.stringify({projects:{sample:root,alias:root,main},stateDir}));
  const call=(project,op,...args)=>spawnSync(process.execPath,[bin,'agent','continuity',op,'--project',project,'--config',config,...args],{encoding:'utf8'});
  function run(op,...args){
    const result=call('sample',op,...args);
    assert.equal(result.status,0,result.stderr);
    return JSON.parse(result.stdout);
  }
  const revise=(row,...args)=>['--id',row.id,'--revision',String(row.revision),...args];
  const preview=()=>run('repair-preview','--path',path,'--pointer',pointer,'--value','true');
  return {main,root,stateDir,call,run,revise,preview,file:join(root,path)};
}
test('explicit boolean goal executes approved exact change and verifies host receipt across actual CLI processes',t=>{
  const f=fixture(t), draft=f.preview(), args=f.revise(draft);
  assert.equal(draft.state,'draft');
  assert.match(f.call('sample','repair-run',...args).stderr,/只有已批准|没有待验收/);
  assert.match(f.call('alias','repair-approve',...args).stderr,/不属于当前项目/);
  assert.match(f.call('main','repair-preview','--path',path,'--pointer',pointer,'--value','true').stderr,/linked worktree/);
  const approved=f.run('repair-approve',...args);
  assert.equal(readFileSync(f.file,'utf8'),prior);
  assert.match(f.call('sample','repair-apply',...args).stderr,/版本已变化/);
  const written=f.run('repair-apply',...f.revise(approved));
  assert.equal(written.state,'written');
  assert.equal(readFileSync(f.file,'utf8'),desired);
  assert.equal(readFileSync(join(f.main,path),'utf8'),prior);
  const verified=f.run('repair-run',...f.revise(written)); // fresh process; read only
  assert.equal(verified.state,'verified');
  assert.equal(verified.verifiedAcceptance.profile,'json-scalar/v1');
  assert.equal(verified.verifiedAcceptance.digest,draft.authorization.afterDigest);
  assert.equal(verified.verifiedAcceptance.attemptId,written.attempt.id);
  assert.equal(verified.verifiedAcceptance.source,'write-receipt');
  assert.notEqual(f.call('sample','repair-run',...f.revise(verified)).status,0);
});

test('interrupted prewrite never replays and recovery confirms only exact after bytes',t=>{
  const f=fixture(t), approved=f.run('repair-approve',...f.revise(f.preview()));
  const store=new ContinuityStore({stateDir:f.stateDir,root:f.root,project:'sample'});
  const interrupted=store.write((s,now)=>{
    const row=s.repairGoals[approved.id];
    row.state='applying';row.revision++;row.attempt={id:'synthetic-crash-attempt',intentAt:now};
    return row;
  });
  assert.match(f.call('sample','repair-run',...f.revise(interrupted)).stderr,/不会重试写入/);
  assert.match(f.call('sample','repair-apply',...f.revise(interrupted)).stderr,/不会重放/);
  assert.equal(readFileSync(f.file,'utf8'),prior);
  writeFileSync(f.file,desired.replace('untouched','changed'));
  assert.match(f.call('sample','repair-verify',...f.revise(interrupted)).stderr,/未见到精确/);
  writeFileSync(f.file,desired); // fixture for a process lost after rename but before observing receipt
  const recovered=f.run('repair-run',...f.revise(interrupted));
  assert.equal(recovered.state,'verified');
  assert.equal(recovered.verifiedAcceptance.source,'recovered-output');
  assert.equal(recovered.verifiedAcceptance.attemptId,interrupted.attempt.id);
});

test('stale preview cannot write even if the target field is still the same',t=>{
  const f=fixture(t), approved=f.run('repair-approve',...f.revise(f.preview()));
  const changed=prior.replace('"untouched":true','"untouched":false');
  writeFileSync(f.file,changed);
  assert.match(f.call('sample','repair-run',...f.revise(approved)).stderr,/内容已变化/);
  assert.equal(readFileSync(f.file,'utf8'),changed);
});

test('revoked exact authorization cannot write, including from a fresh process',t=>{
  const f=fixture(t), approved=f.run('repair-approve',...f.revise(f.preview()));
  const cancelled=f.run('repair-cancel',...f.revise(approved));
  assert.equal(cancelled.state,'cancelled');
  assert.match(f.call('sample','repair-run',...f.revise(approved)).stderr,/版本已变化/);
  assert.match(f.call('sample','repair-run',...f.revise(cancelled)).stderr,/只有已批准/);
  assert.equal(readFileSync(f.file,'utf8'),prior);
});

test('one repair-run reaches the approved result in two-space JSON while preserving every other byte',t=>{
  const f=fixture(t);
  const pretty=JSON.stringify(JSON.parse(prior),null,2)+'\n';
  writeFileSync(f.file,pretty);
  const draft=f.preview(), approved=f.run('repair-approve',...f.revise(draft));
  const receipt=f.run('repair-run',...f.revise(approved));
  assert.equal(receipt.state,'verified');
  assert.equal(readFileSync(f.file,'utf8'),pretty.replace('false','true'));
  assert.equal(f.run('repair-status','--id',draft.id).verifiedAcceptance.attemptId,receipt.attempt.id);
});

test('losing the exact tracked index entry after durable reservation never changes file bytes',async t=>{
  const f=fixture(t), approved=f.run('repair-approve',...f.revise(f.preview()));
  const store=new ContinuityStore({stateDir:f.stateDir,root:f.root,project:'sample'});
  const write=store.write.bind(store);
  store.write=fn=>{
    const result=write(fn);
    if(result?.id===approved.id&&result.state==='applying'){
      execFileSync('/usr/bin/git',['-C',f.root,'rm','-q','--cached','--',path]);
      assert.equal(readFileSync(f.file,'utf8'),prior);
    }
    return result;
  };
  await assert.rejects(new RepairGoalDriver(store).apply(approved.id,approved.revision),/Git 跟踪/);
  assert.equal(readFileSync(f.file,'utf8'),prior);
  const pending=f.run('repair-status','--id',approved.id);
  assert.equal(pending.state,'applying');
  assert.match(f.call('sample','repair-run',...f.revise(pending)).stderr,/不会重试写入/);
});

test('parent directory fsync failure cannot produce a durable write receipt or replay',async t=>{
  const f=fixture(t), approved=f.run('repair-approve',...f.revise(f.preview()));
  const store=new ContinuityStore({stateDir:f.stateDir,root:f.root,project:'sample'});
  const repair=new RepairGoalDriver(store);
  const target=fs.statSync(f.root);
  const fsync=fs.fsyncSync;
  t.mock.method(fs,'fsyncSync',fd=>{
    const info=fs.fstatSync(fd);
    if(info.isDirectory()&&info.dev===target.dev&&info.ino===target.ino)
      throw Object.assign(new Error('SYNTHETIC_DIRECTORY_FSYNC_FAILURE'),{code:'EIO'});
    return fsync(fd);
  });
  syncBuiltinESMExports();
  try {
    await assert.rejects(repair.apply(approved.id,approved.revision),/SYNTHETIC_DIRECTORY_FSYNC_FAILURE/);
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
  assert.equal(readFileSync(f.file,'utf8'),desired);
  const pending=f.run('repair-status','--id',approved.id);
  assert.equal(pending.state,'applying');
  assert.equal(pending.appliedDigest,undefined);
  assert.match(f.call('sample','repair-apply',...f.revise(pending)).stderr,/不会重放/);
  assert.equal(f.run('repair-verify',...f.revise(pending)).verifiedAcceptance.source,'recovered-output');
});

test('the final authorization callback cannot move the selected working file past its identity check',async t=>{
  const f=fixture(t);
  const digest=trackedProjectDigest(f.root,path), newer=prior+'\n';
  await assert.rejects(useProjectTool(f.root,'edit',{path,digest,find:prior,replace:desired},{
    signal:new AbortController().signal,allowWrite:true,confirm:async()=>true,beforeWrite(){},
    beforeCommit(){writeFileSync(f.file,newer);},
  }),/文件发生变化/);
  assert.equal(readFileSync(f.file,'utf8'),newer);
});

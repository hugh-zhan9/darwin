import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { openDarwinRecords } from '../src/darwin-records.mjs';
import { runDarwinRecordsCli } from '../src/darwin-records-cli.mjs';

test('check-history compares only one scoped, tracked baseline and never reopens or emits file contents',async t=>{
  const temp=realpathSync(mkdtempSync(join(tmpdir(),'darwin-history-evidence-')));
  t.after(()=>rmSync(temp,{recursive:true,force:true}));
  const root=join(temp,'project'), stateDir=join(temp,'state');
  mkdirSync(root);mkdirSync(stateDir);
  const git=(...args)=>execFileSync('/usr/bin/git',['-C',root,...args],{stdio:'ignore'});
  git('init');
  const tracked=join(root,'spec.txt'), previous='old premise\n', next='new evidence should not be printed\n';
  writeFileSync(tracked,previous);
  git('add','spec.txt');
  const digest=content=>createHash('sha256').update(content).digest('hex');
  const config={root,stateDir,project:'demo'}, records=openDarwinRecords(config);
  const newHistory=source=>records.add('history',{title:'A choice',alternative:'Alternative',rationale:'Not now',
    premise:'Old premise',reopenWhen:'Recheck condition',baseline:{source,finding:'Observed previous premise'}});
  const row=newHistory('git-worktree:spec.txt#sha256:'+digest(previous));
  const cli=async (id,project=config.project)=>{
    const outputs=[];
    const result=await runDarwinRecordsCli(['--project',project,'check-history',id],{
      loadConfig:()=>config,output:value=>outputs.push(value),
      input:{async *[Symbol.asyncIterator](){assert.fail('The read-only command must not consume stdin');}},
    });
    assert.deepEqual(outputs.map(s=>JSON.parse(s)),[result]);
    assert.doesNotMatch(outputs[0],/new evidence should not be printed/);
    return result;
  };
  assert.equal((await cli(row.id)).comparison,'unchanged');
  writeFileSync(tracked,next);
  const different=await cli(row.id);
  assert.equal(different.comparison,'changed');
  assert.equal(different.currentDigest,digest(next));
  assert.equal(different.currentSource,'git-worktree:spec.txt#sha256:'+digest(next));
  assert.equal(different.reopenWhen,'Recheck condition');
  assert.equal((await cli(newHistory('old manual notes').id)).comparison,'no_tracked_baseline');
  assert.equal((await cli(newHistory('git-worktree:../secret#sha256:'+digest(previous)).id)).comparison,'unavailable');
  await assert.rejects(cli(row.id,'another-project'));
  git('rm','--cached','-f','spec.txt');
  assert.equal((await cli(row.id)).comparison,'unavailable');
  assert.deepEqual(records.get(row.id),row);
});

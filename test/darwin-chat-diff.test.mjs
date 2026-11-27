import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inspectDarwinDiff } from '../src/darwin-chat-diff.mjs';

function fixture(t){
  const root=realpathSync(mkdtempSync(join(tmpdir(),'darwin-diff-')));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const git=(...args)=>execFileSync('/usr/bin/git',['-C',root,...args],{
    env:{PATH:'/usr/bin:/bin',GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:'/dev/null'},
  });
  const write=(path,value)=>writeFileSync(join(root,path),value);
  git('init','-q');
  git('config','user.email','fixture@example.invalid');
  git('config','user.name','Fixture');
  return {root,git,write};
}

test('shows staged and unstaged tracked names, with bounded text patches, hiding sensitive and untracked paths',t=>{
  const {root,git,write}=fixture(t);
  for(const path of ['first.js','deleted.js','bare.js','private.key'])write(path,'initial bytes');
  git('add','.');
  git('commit','-qm','initial');
  assert.equal(inspectDarwinDiff(root).match(/No changes/g).length,1); // private path is explicitly hidden
  write('first.js','staged bytes');
  write('private.key','private SECRET inside');
  git('add','first.js','private.key');
  write('first.js','more local bytes');
  write('bare.js','other local bytes');
  write('untracked.js','should not appear');
  rmSync(join(root,'deleted.js'));
  const result=inspectDarwinDiff(root);
  assert.match(result,/Staged[^\n]*\nM first\.js/);
  assert.match(result,/Unstaged[^\n]*\nM bare\.js\nD deleted\.js\nM first\.js/);
  assert.doesNotMatch(result,/private\.key|SECRET|untracked\.js/);
  assert.match(result,/-1 initial bytes.*\n\+1 staged bytes/);
  assert.match(result,/-1 staged bytes.*\n\+1 more local bytes/);
  const sub=join(root,'sub');
  mkdirSync(sub);
  assert.throws(()=>inspectDarwinDiff(sub),/worktree root/);
});

test('ignores repository filters, external diff and fsmonitor for both comparisons',t=>{
  const {root,git,write}=fixture(t);
  write('tracked.txt','before');
  write('.gitattributes','tracked.txt filter=trap diff=trap\n');
  git('add','.');
  git('commit','-qm','initial');
  write('tracked.txt','after');
  git('add','tracked.txt');
  write('tracked.txt','unstaged');
  const command='touch '+JSON.stringify(join(root,'EXECUTED'));
  for(const [key,value] of [['filter.trap.clean',command],['filter.trap.required','true'],['diff.external',command],
    ['diff.trap.textconv',command],['core.fsmonitor',command]])git('config',key,value);
  const result=inspectDarwinDiff(root);
  assert.equal(result.match(/M tracked\.txt/g).length,2);
  assert.equal(existsSync(join(root,'EXECUTED')),false);
});

test('unborn empty index displays both clean sections',t=>{
  const {root}=fixture(t);
  assert.equal(inspectDarwinDiff(root).match(/No changes/g).length,2);
});

test('keeps binary and over-limit changes in summary without exposing contents',t=>{
  const {root,git,write}=fixture(t);
  write('blob.bin',Buffer.from('alpha\0BINARY-PRIVATE'));
  write('overlong.txt','older\n'.repeat(201));
  git('add','.');
  git('commit','-qm','initial');
  write('blob.bin',Buffer.from('beta\0BINARY-PRIVATE'));
  write('overlong.txt','newer\n'.repeat(201));
  const result=inspectDarwinDiff(root);
  assert.match(result,/M blob\.bin/);
  assert.match(result,/M overlong\.txt/);
  assert.doesNotMatch(result,/BINARY-PRIVATE|older|newer/);
  assert.match(result,/no preview/);
});

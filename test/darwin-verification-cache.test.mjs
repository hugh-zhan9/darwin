import {test} from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {spawnSync} from 'node:child_process';
import {checkDarwinNodeSyntax,runCachedSyntaxCli} from '../src/darwin-verification-cache.mjs';
import {useProjectTool} from '../src/darwin-chat-tools.mjs';

function fixture(t){
  const dir=fs.realpathSync(fs.mkdtempSync(join(tmpdir(),'darwin-verify-')));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const cwd=join(dir,'repo'), cacheDirectory=join(dir,'cache');
  fs.mkdirSync(cwd);
  function git(...args){assert.equal(spawnSync('/usr/bin/git',['-C',cwd,...args]).status,0);}
  git('init','-q');
  return {dir,cwd,git,cacheDirectory,run:path=>runCachedSyntaxCli([path],{cwd,cacheDirectory,write(){}})};
}

test('only stable tracked syntax can pass, and preview reuse cannot affect the live project check',async t=>{
  const f=fixture(t), source=join(f.cwd,'source.mjs');
  fs.writeFileSync(source,'export const n = 1;\n');
  await assert.rejects(f.run('source.mjs'));
  f.git('add','source.mjs');
  const one=await f.run('source.mjs');
  assert.equal(one.outcome,'pass');assert.equal(one.evidence,'fresh-parse');assert.equal(one.liveGate,false);
  const two=await f.run('source.mjs');
  // A runtime whose loader cannot be fingerprinted (e.g. macOS dyld shared
  // cache with no file identities) intentionally never reuses results.
  if(fs.existsSync(f.cacheDirectory))assert.equal(two.evidence,'cached-preview');
  else assert.equal(two.evidence,'fresh-parse');
  const live=await useProjectTool(f.cwd,'check',{path:'source.mjs'},{signal:new AbortController().signal});
  assert.equal(live.result.outcome,'pass');assert.equal(live.result.evidence,undefined);
  fs.writeFileSync(source,'export const n = ;\n');
  const failed=await f.run('source.mjs');
  assert.equal(failed.outcome,'fail');assert.equal(failed.evidence,'fresh-parse');
  assert.equal(failed.line,1);
  assert.equal((await f.run('source.mjs')).evidence,'fresh-parse');
  fs.writeFileSync(source,'export const n = 1;\n');
  f.git('rm','--cached','source.mjs');
  await assert.rejects(f.run('source.mjs'));
});

test('cache cannot cross dialects or follow unsafe cache storage',t=>{
  const f=fixture(t);
  const run=(dialect,cacheDirectory=f.cacheDirectory)=>checkDarwinNodeSyntax('export const n = 1;\n',{dialect,cacheDirectory,offlinePreview:true});
  assert.equal(run('module').outcome,'pass');
  assert.equal(run('commonjs').outcome,'fail');
  assert.equal(run('commonjs').evidence,'fresh-parse');
  const linked=join(f.dir,'link'), target=join(f.dir,'outside');
  fs.mkdirSync(target,{mode:0o700});fs.symlinkSync(target,linked);
  assert.equal(run('module',linked).evidence,'fresh-parse');
  assert.deepEqual(fs.readdirSync(target),[]);
  if(fs.existsSync(f.cacheDirectory)){
    const [name]=fs.readdirSync(f.cacheDirectory);
    const item=join(f.cacheDirectory,name), prev=fs.readFileSync(item,'utf8');
    fs.rmSync(item);const foreign=join(target,'marker');
    fs.writeFileSync(foreign,prev,{mode:0o600});fs.symlinkSync(foreign,item);
    assert.equal(run('module').evidence,'fresh-parse');
    assert.equal(fs.readFileSync(foreign,'utf8'),prev);
  }
});

test('failed and live parses leave no cache, and no source code or child env enters a receipt',async t=>{
  const f=fixture(t), source=join(f.cwd,'private.cjs');
  fs.writeFileSync(source,'const n = ;\n');
  f.git('add','private.cjs');
  assert.equal((await f.run('private.cjs')).outcome,'fail');
  assert.equal(fs.existsSync(f.cacheDirectory),false);
  const code='throw Error("PRIVATELY_MARKED_SOURCE");';
  const output=checkDarwinNodeSyntax(code,{dialect:'commonjs',cacheDirectory:f.cacheDirectory});
  assert.deepEqual(output,{outcome:'pass',evidence:'fresh-parse'});
  assert.equal(fs.existsSync(f.cacheDirectory),false);
  assert.equal(checkDarwinNodeSyntax(code,{dialect:'commonjs',cacheDirectory:f.cacheDirectory,offlinePreview:true}).outcome,'pass');
  for(const name of fs.existsSync(f.cacheDirectory)?fs.readdirSync(f.cacheDirectory):[]){
    const p=join(f.cacheDirectory,name);
    assert.equal(fs.statSync(p).mode&0o777,0o600);
    assert.doesNotMatch(fs.readFileSync(p,'utf8'),/PRIVATELY_MARKED_SOURCE|PATH|LANG/);
  }
});

test('a changed snapshot cannot fill the cache or be represented by a prior success',t=>{
  const f=fixture(t);
  const options={dialect:'commonjs',cacheDirectory:f.cacheDirectory,offlinePreview:true};
  const code='let x = 42;';
  const changed={outcome:'unknown',evidence:'source-changed'};
  assert.deepEqual(checkDarwinNodeSyntax(code,{...options,validateSnapshot:()=>false}),changed);
  assert.equal(fs.existsSync(f.cacheDirectory),false);
  assert.equal(checkDarwinNodeSyntax(code,options).outcome,'pass');
  assert.deepEqual(checkDarwinNodeSyntax(code,{...options,validateSnapshot:()=>false}),changed);
});

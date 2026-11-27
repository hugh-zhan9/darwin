import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import {execFileSync} from 'node:child_process';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {describeDarwinModel} from '../src/darwin-chat-http.mjs';
import {readDarwinNativeConfig,nativeModelFields,readDarwinModelPreview} from '../src/darwin-native-config.mjs';
import {loadConfig} from '../src/config.mjs';

const token='synthetic-private-file-0f4ba';
function fixture(t) {
  const dir=fs.realpathSync(fs.mkdtempSync(join(tmpdir(),'darwin-native-auth-')));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const repo=join(dir,'repo'), privateDir=join(dir,'settings');
  fs.mkdirSync(repo);fs.mkdirSync(privateDir,{mode:0o700});
  const path=join(privateDir,'config.json'), config={
    appId:'cli_fixture', ownerOpenId:'owner',botOpenId:'bot',projects:{fixture:repo},stateDir:join(dir,'state'),
    defaultModel:{provider:'fixture',id:'model'},
    modelProviders:{fixture:{baseUrl:'https://example.invalid/v1',models:[{id:'model'}],apiKey:token}},
  };
  const write=(dest=path,value=config)=>fs.writeFileSync(dest,JSON.stringify(value),{mode:0o600});
  return {dir,repo,privateDir,path,config,write};
}

test('inline credentials must be from a stable private file and are absent from gateway configuration and model descriptions',t=>{
  const f=fixture(t);f.write();
  const saved=readDarwinNativeConfig(f.path), native=nativeModelFields(saved);
  assert.throws(()=>describeDarwinModel(f.config),/配置无效/);
  const description=describeDarwinModel(native);
  assert.equal(description.destination,'https://example.invalid/v1/chat/completions');
  assert.ok(!JSON.stringify(description).includes(token));
  const gateway=loadConfig(f.path,{},false);
  assert.equal(gateway.modelProviders,undefined);
  assert.ok(!JSON.stringify(gateway).includes(token));
  fs.writeFileSync(f.path,'{"apiKey": '+token+'!');
  assert.throws(()=>loadConfig(f.path,{},false),{message:'Darwin 本机配置不是有效的 JSON。'});
  assert.throws(()=>readDarwinNativeConfig(f.path),{message:'Darwin 本机配置无效。'});
});

test('refuses inline secrets from unsafe modes, symlinks, hardlinks and Git worktrees',t=>{
  const f=fixture(t);f.write();
  fs.chmodSync(f.path,0o644);
  assert.throws(()=>readDarwinNativeConfig(f.path),/私有配置文件/);
  fs.chmodSync(f.path,0o600);
  fs.chmodSync(f.privateDir,0o755);
  assert.throws(()=>readDarwinNativeConfig(f.path),/私有配置文件/);
  fs.chmodSync(f.privateDir,0o700);
  const link=join(f.privateDir,'alias.json');
  fs.symlinkSync(f.path,link);
  assert.throws(()=>readDarwinNativeConfig(link));
  const alias=join(f.dir,'settings-alias');
  fs.symlinkSync(f.privateDir,alias);
  assert.throws(()=>readDarwinNativeConfig(join(alias,'config.json')),/私有配置文件/);
  fs.unlinkSync(link);fs.linkSync(f.path,link);
  assert.throws(()=>readDarwinNativeConfig(f.path),/私有配置文件/);
  fs.unlinkSync(link);
  execFileSync('/usr/bin/git',['init','-q',f.privateDir]);
  assert.throws(()=>readDarwinNativeConfig(f.path),/Git.*项目工作树/);
});

test('inline and env reference cannot be combined; env-only remains compatible',t=>{
  const f=fixture(t);
  f.config.modelProviders.fixture.apiKeyEnv='DARWIN_FIXTURE_ENV';
  f.write();
  assert.throws(()=>describeDarwinModel(nativeModelFields(readDarwinNativeConfig(f.path))),/配置无效/);
  delete f.config.modelProviders.fixture.apiKey;
  f.write();fs.chmodSync(f.path,0o644);
  assert.equal(describeDarwinModel(nativeModelFields(readDarwinNativeConfig(f.path))).selection.id,'model');
});

test('idle TUI projects only local model display fields, never endpoint, inline auth, or workspace config',async t=>{
  const f=fixture(t);f.write();
  const preview=await readDarwinModelPreview(f.path,f.repo);
  assert.deepEqual(preview,{model:'fixture/model',effort:'Provider default'});
  assert.ok(!JSON.stringify(preview).includes(token));
  assert.ok(!JSON.stringify(preview).includes('example.invalid'));
  assert.equal(await readDarwinModelPreview(f.path,f.dir),null);
  fs.chmodSync(f.path,0o644);
  assert.equal(await readDarwinModelPreview(f.path,f.repo),null);
  fs.chmodSync(f.path,0o600);
  const alias=join(f.privateDir,'alias.json');fs.symlinkSync(f.path,alias);
  assert.equal(await readDarwinModelPreview(alias,f.repo),null);
  f.config.defaultModel.id=token; f.config.modelProviders.fixture.models=[{id:token}]; f.write();
  assert.equal(await readDarwinModelPreview(f.path,f.repo),null);
});

test('only protected non-workspace config can opt into direct input trust',t=>{
  const f=fixture(t);
  delete f.config.modelProviders.fixture.apiKey;
  f.config.modelProviders.fixture.apiKeyEnv='DARWIN_KEY';
  const trust={provider:'fixture',id:'model',binding:'0'.repeat(64)};
  f.config.trustedChatRecipient=trust;
  f.write();
  assert.deepEqual(nativeModelFields(readDarwinNativeConfig(f.path)).trustedChatRecipient,trust);
  fs.chmodSync(f.path,0o644);
  assert.equal(nativeModelFields(readDarwinNativeConfig(f.path)).trustedChatRecipient,undefined);
  fs.chmodSync(f.path,0o600);
  execFileSync('/usr/bin/git',['init','-q',f.privateDir]);
  assert.equal(nativeModelFields(readDarwinNativeConfig(f.path)).trustedChatRecipient,undefined);
});

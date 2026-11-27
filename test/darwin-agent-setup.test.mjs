import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { describeDarwinModel } from '../src/darwin-chat-http.mjs';
import { readDarwinNativeConfig } from '../src/darwin-native-config.mjs';
import { runAgentSetup } from '../src/darwin-agent-setup.mjs';

const bin=fileURLToPath(new URL('../bin/darwin.mjs',import.meta.url));
const original={projects:{demo:'/tmp/demo'},stateDir:'/tmp/darwin-state',unknown:{flag:true},
  modelProviders:{other:{baseUrl:'https://api.example.test/v1',apiKeyEnv:'OTHER_API_KEY',models:[{id:'model-a'}]}}};
const answers=['main','team/model-v2','https://api.example.test/v1','DARWIN_MODEL_KEY','yes'];
function make(t) {
  const tmp=realpathSync(mkdtempSync(join(tmpdir(),'darwin-setup-')));
  t.after(()=>rmSync(tmp,{recursive:true,force:true}));
  const config=join(tmp,'config.json'), messages=[];
  const write=(p=config,v=original)=>writeFileSync(p,JSON.stringify(v),{mode:0o600});
  const read=(p=config)=>JSON.parse(readFileSync(p,'utf8'));
  write();
  const run=(next=answers,flags=[],file=config,hook)=> {
    const entries=next.slice();
    return runAgentSetup(flags,file,{print:value=>messages.push(value),ask:async()=>{if(entries.length===1)hook?.();return entries.shift();}});
  };
  return {tmp,config,messages,write,read,run};
}
test('setup only stores model and env reference after confirmation, preserving other fields',async t=>{
  const f=make(t);
  chmodSync(f.config,0o644);
  const before=f.read();
  assert.equal(await f.run([...answers.slice(0,-1),'no']),undefined);
  assert.deepEqual(f.read(),before);
  assert.deepEqual(await f.run(),{provider:'main',id:'team/model-v2'});
  assert.deepEqual(f.read(),{...before,modelProviders:{...before.modelProviders,main:{
    baseUrl:'https://api.example.test/v1',apiKeyEnv:'DARWIN_MODEL_KEY',models:[{id:'team/model-v2'}]}},
    defaultModel:{provider:'main',id:'team/model-v2'}});
  assert.equal(statSync(f.config).mode&0o777,0o600);
  assert.match(f.messages.at(-1),/未发送模型请求/);
});
test('setup rejects unsafe endpoints and env values, requires explicit loopback flag and no hidden network probe',async t=>{
  const f=make(t);
  for(const endpoint of ['https://someone:secret@api.example.test/v1','https://api.example.test/v1?key=value',
    'http://localhost:8000/v1','http://api.example.test/v1','http://2130706433:8000/v1']) {
    await assert.rejects(f.run([answers[0],answers[1],endpoint,answers[3],answers[4]],['--allow-local']),/Base URL/);
  }
  await assert.rejects(f.run([...answers.slice(0,3),'sk-secret-not-an-env-ref','yes']),/环境变量名/);
  const local=[answers[0],answers[1],'http://127.0.0.1:1/v1',answers[3],answers[4]];
  await assert.rejects(f.run(local),/Base URL/);
  await f.run(local,['--allow-local']);
  assert.equal(f.read().modelProviders.main.allowLocal,true);
});
test('setup refuses stale edits, hardlinks, symlinks, and tracked Git files even if ignored',async t=>{
  const f=make(t);
  await assert.rejects(f.run(answers,[],f.config,()=>f.write(f.config,{...original,concurrent:true})),/未覆盖/);
  assert.equal(f.read().concurrent,true);
  const alias=join(f.tmp,'hard.json');
  linkSync(f.config,alias);
  await assert.rejects(f.run(answers,[],alias),/普通文件/);
  const link=join(f.tmp,'link.json');
  symlinkSync(f.config,link);
  await assert.rejects(f.run(answers,[],link));
  const repo=join(f.tmp,'repo'), config=join(repo,'config.json');
  mkdirSync(repo);
  const git=(...args)=>execFileSync('/usr/bin/git',['-C',repo,...args],{stdio:'ignore'});
  git('init','-q');f.write(config);
  await assert.rejects(f.run(answers,[],config),/未忽略/);
  writeFileSync(join(repo,'.gitignore'),'config.json\n');git('add','-f','config.json');
  await assert.rejects(f.run(answers,[],config),/已跟踪/);
  git('rm','-f','--cached','--','config.json');
  await f.run(answers,[],config);
  assert.equal(f.read(config).defaultModel.provider,'main');
});
test('actual noninteractive CLI --help and setup missing private config leave no outbound or writes',async t=>{
  const f=make(t), missing=join(f.tmp,'missing.json');
  const help=execFileSync(process.execPath,[bin,'agent','setup','--help'],{encoding:'utf8'});
  assert.match(help,/darwin agent setup/);
  await assert.rejects(f.run(answers,['--config',missing]),/缺少配置文件.*projects/);
});

test('existing model metadata survives re-selection and credentialless loopback needs explicit opt-in',async t=>{
  const f=make(t);
  f.write(f.config,{...original,modelProviders:{main:{baseUrl:answers[2],apiKeyEnv:answers[3],
    models:[{id:answers[1],efforts:['low','high']},{id:'other'}]}}});
  await f.run();
  assert.deepEqual(f.read().modelProviders.main.models,[{id:answers[1],efforts:['low','high']},{id:'other'}]);
  await f.run(['main','team/model-v2','http://[::1]:7/v1','','yes'],['--allow-local']);
  assert.equal(Object.hasOwn(f.read().modelProviders.main,'apiKeyEnv'),false);
  assert.equal(f.read().modelProviders.main.allowLocal,true);
  assert.match(f.messages.join('\n'),/其他已登记模型也使用新端点/);
});

test('trust-default saves exact model and destination only after explicit confirmation and never exposes auth',async t=>{
  const f=make(t), inline='synthetic-setup-secret-not-output';
  const before={...original,defaultModel:{provider:'other',id:'model-a'},modelProviders:{
    other:{baseUrl:'https://api.example.test/v1',apiKey:inline,models:[{id:'model-a'}]}}};
  f.write(f.config,before);
  assert.equal(await f.run(['no'],['--trust-default']),undefined);
  assert.deepEqual(f.read(),before);
  const expected=describeDarwinModel(readDarwinNativeConfig(f.config,{requirePrivate:true}));
  assert.deepEqual(await f.run(['yes'],['--trust-default']),expected.selection);
  assert.deepEqual(f.read().trustedChatRecipient,{...expected.selection,binding:expected.binding});
  assert.match(f.messages.join(' '),/https:\/\/api.example.test\/v1\/chat\/completions/);
  assert.ok(!f.messages.join(' ').includes(inline));
  assert.equal(statSync(f.config).mode&0o777,0o600);
  await assert.rejects(f.run(['yes'],['--trust-default','--allow-local']),/darwin agent setup/);
});

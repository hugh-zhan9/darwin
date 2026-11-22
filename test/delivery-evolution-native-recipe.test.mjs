import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {chmodSync,linkSync,lstatSync,mkdirSync,mkdtempSync,readFileSync,readlinkSync,realpathSync,rmSync,symlinkSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {dirname,join,relative} from 'node:path';
import * as recipe from '../scripts/build-app-recipe.mjs';

const sha=bytes=>createHash('sha256').update(bytes).digest('hex');
const sourcePath='src/cli.mjs', assertionPath='Contents/Resources/app/bin/cli.mjs';
const builtAt='2026-11-22T00:00:00.123Z';
function fixture(t){
  const parent=realpathSync(mkdtempSync(join(tmpdir(),'darwin-native-recipe-')));
  t.after(()=>rmSync(parent,{recursive:true,force:true}));
  const source=join(parent,'source'), workspace=join(parent,'first');mkdirSync(workspace);
  const pkg={name:'fixture',version:'0.1.0'};
  const lock={lockfileVersion:3,packages:{'':pkg,
    'node_modules/demo':{version:'1.0.0',resolved:'https://registry.example.invalid/demo.tgz',hasInstallScript:true},
    'node_modules/esbuild':{version:'0.28.2',dev:true,resolved:'https://registry.example.invalid/esbuild.tgz'},
    'node_modules/no-linux':{version:'1.0.0',os:['linux'],resolved:'https://registry.example.invalid/linux.tgz'},
    'node_modules/not-x64':{version:'1.0.0',cpu:['!x64'],resolved:'https://registry.example.invalid/not-x64.tgz'},
  }};
  const files={ [sourcePath]:'/* inert test inputs */\n','bin/darwin.mjs':'entry\n','packages/god-ui/main.jsx':'UI\n',
    'scripts/app-launcher.c':'launcher\n','assets/DarwinFinch.icns':'icon\n','package.json':JSON.stringify(pkg),'package-lock.json':JSON.stringify(lock)};
  const sourceFiles=Object.entries(files).map(([path,bytes])=>{
    const file=join(source,path);mkdirSync(dirname(file),{recursive:true});writeFileSync(file,bytes);
    const mode=path==='bin/darwin.mjs'?'100755':'100644';chmodSync(file,Number.parseInt(mode.slice(-3),8));return {path,mode,sha256:sha(bytes)};
  });
  const assertion={sourcePath,sourceSha256:sha(files[sourcePath]),gitMode:'100644',installedPath:assertionPath};
  const materials=Object.fromEntries(['recipe','node','cache','archives','clang','sdk'].map(key=>[key,sha(key)]));
  return {parent,source,workspace,sourceFiles,assertion,materials,lock,commit:'a'.repeat(40),tree:'b'.repeat(40),builtAt,version:'v0.1.0',
    nodeVersion:'v24.22.1',arch:'arm64',deploymentTarget:'14.0',runtimeCompatibility:{readerVersion:6,executionModes:['room/v1']},
    nodeRoot:join(parent,'node'),cacheSeed:join(parent,'cache'),clang:join(parent,'clang'),sdk:join(parent,'sdk')};
}
function emitted(plan,bytes='fake output for metadata validation; never executed\n'){
  const bundle=join(plan.workspace,'Darwin.app',assertionPath);mkdirSync(dirname(bundle),{recursive:true});writeFileSync(bundle,bytes);
  const input=join(plan.workingSource,sourcePath), sourceBytes=readFileSync(join(plan.source,sourcePath));
  mkdirSync(dirname(input),{recursive:true});writeFileSync(input,sourceBytes,{mode:0o644});
  const output=relative(plan.workingSource,bundle);
  return {bundle,input,bytes,output,graph:{inputs:{[sourcePath]:{bytes:sourceBytes.length,imports:[]}},outputs:{[output]:{entryPoint:sourcePath,bytes:Buffer.byteLength(bytes),inputs:{[sourcePath]:{bytesInOutput:6}}}}}};
}

test('native recipe plans fixed offline commands and produces a checkout-independent format 3 identity',t=>{
  const request=fixture(t), first=recipe.planNativeDarwinRecipe(request);
  const second=recipe.planNativeDarwinRecipe({...request,workspace:join(request.parent,'second'),sourceFiles:[...request.sourceFiles].reverse()});
  assert.equal(first.build,second.build);
  for(const [key,value] of [['builtAt','2026-11-22T00:00:00.124Z'],['commit','c'.repeat(40)],['tree','d'.repeat(40)],['materials',{...request.materials,archives:sha('different offline set')}]] ){
    assert.notEqual(recipe.planNativeDarwinRecipe({...request,[key]:value}).build,first.build);
  }
  assert.throws(()=>recipe.planNativeDarwinRecipe({...request,builtAt:'2026-11-22T00:00:00Z'}),/builtAt/);
  assert.throws(()=>recipe.planNativeDarwinRecipe({...request,commit:'HEAD'}),/commit/);
  assert.throws(()=>recipe.planNativeDarwinRecipe({...request,assertion:{...request.assertion,installedPath:'Contents/Resources/app/bin/invented.mjs'}}),/assertion/);
  assert.throws(()=>recipe.planNativeDarwinRecipe({...request,assertion:{...request.assertion,sourceSha256:sha('unreviewed')}}),/assertion/);
  const {bytes,graph}=emitted(first), mapping=recipe.inspectNativeDarwinAssertion(first,graph), manifest=recipe.nativeDarwinManifest(first,mapping);
  assert.deepEqual(mapping,{...request.assertion,outputSha256:sha(bytes),bytesInOutput:6,outputBytes:Buffer.byteLength(bytes)});
  assert.deepEqual([manifest.buildFormat,manifest.build,manifest.revision,manifest.tree,manifest.builtAt,manifest.dirty], [3,first.build,request.commit,request.tree,builtAt,false]);
  assert.equal(manifest.sourceFiles[sourcePath],request.assertion.sourceSha256);
  for(const command of [first.commands.tools,first.commands.production]){
    assert.ok(command.args.includes('ci'));assert.ok(command.args.includes('--offline'));
    assert.ok(command.args.includes('--ignore-scripts=false'));assert.equal(command.bin,join(request.nodeRoot,'bin/node'));
  }
  assert.ok(first.commands.tools.args.includes('--include=dev'));assert.ok(first.commands.production.args.includes('--omit=dev'));
  assert.equal(Object.keys(first.bundleOptions.entryPoints).length,5);
  assert.equal(first.commands.launchers.length,2);
  assert.ok(first.commands.launchers.every(step=>step.args.includes('-Wl,-no_uuid')));
});

test('both native launchers translate only the clang architecture spelling',t=>{
  const request=fixture(t);
  for(const [nodeArch,clangArch] of [['arm64','arm64'],['x64','x86_64']]){
    const plan=recipe.planNativeDarwinRecipe({...request,arch:nodeArch});
    assert.equal(plan.arch,nodeArch);
    assert.equal(recipe.nativeDarwinManifest(plan).arch,nodeArch);
    assert.deepEqual(plan.commands.launchers.map(({args})=>[args.slice(0,2),relative(plan.contents,args.at(-1))]),[
      [['-arch',clangArch],'MacOS/darwin'],[['-arch',clangArch],'MacOS/darwin-desktop'],
    ]);
  }
});

test('preflight uses actual reviewed source bytes and modes, not package metadata or extra checkout files',t=>{
  const request=fixture(t), plan=recipe.planNativeDarwinRecipe(request);
  assert.deepEqual(recipe.inspectNativeDarwinSource(plan).lock,request.lock);
  assert.throws(()=>recipe.inspectNativeDarwinSource(recipe.planNativeDarwinRecipe({...request,version:'v9.9.9'})),/version/);
  const lockPath=join(request.source,'package-lock.json'), original=readFileSync(lockPath);
  writeFileSync(lockPath,'changed lock');
  assert.throws(()=>recipe.inspectNativeDarwinSource(plan),/source.*package-lock/);
  writeFileSync(lockPath,original);
  chmodSync(join(request.source,'bin/darwin.mjs'),0o644);
  assert.throws(()=>recipe.inspectNativeDarwinSource(plan),/source.*bin\/darwin/);
  chmodSync(join(request.source,'bin/darwin.mjs'),0o755);
  writeFileSync(join(request.source,'src/undeclared.mjs'),'not reviewed');
  assert.throws(()=>recipe.inspectNativeDarwinSource(plan),/source.*undeclared/);
});

test('assertion requires the actual matching bundle and a positive source contribution',t=>{
  const plan=recipe.planNativeDarwinRecipe(fixture(t)), {graph,bundle,input,bytes,output}=emitted(plan);
  const noContribution=structuredClone(graph);
  noContribution.outputs['../Darwin.app/Contents/Resources/app/bin/darwin.mjs']=structuredClone(graph.outputs[output]);
  delete noContribution.outputs[output].inputs[sourcePath];
  assert.throws(()=>recipe.inspectNativeDarwinAssertion(plan,noContribution),/contribution/);
  graph.outputs[output].inputs[sourcePath].bytesInOutput=0;
  assert.throws(()=>recipe.inspectNativeDarwinAssertion(plan,graph),/contribution/);
  graph.outputs[output].inputs[sourcePath].bytesInOutput=6;
  const original=readFileSync(input);writeFileSync(input,Buffer.alloc(original.length,'a'));
  assert.throws(()=>recipe.inspectNativeDarwinAssertion(plan,graph),/input bytes/);
  writeFileSync(input,original);
  writeFileSync(bundle,bytes+'changed length');
  assert.throws(()=>recipe.inspectNativeDarwinAssertion(plan,graph),/output/);
});

test('offline dependency readiness rejects omitted applicable and stale installed packages',t=>{
  const request=fixture(t), plan=recipe.planNativeDarwinRecipe(request);
  const base=join(plan.workspace,'production'), moduleRoot=join(base,'node_modules');
  const snapshot={};
  for(const path of ['node_modules/demo','node_modules/not-x64']){
    const pkg=join(base,path,'package.json');mkdirSync(dirname(pkg),{recursive:true});writeFileSync(pkg,JSON.stringify({version:'1.0.0'}));
    snapshot[path]={version:'1.0.0'};
  }
  const hidden=join(moduleRoot,'.package-lock.json');
  writeFileSync(hidden,JSON.stringify({packages:snapshot}));
  recipe.assertNativeDarwinDependencies(base,request.lock,plan.arch,false);
  writeFileSync(join(moduleRoot,'demo','package.json'),JSON.stringify({version:'0.0.0'}));
  assert.throws(()=>recipe.assertNativeDarwinDependencies(base,request.lock,plan.arch,false),/demo/);
  writeFileSync(join(moduleRoot,'demo','package.json'),JSON.stringify({version:'1.0.0'}));
  assert.throws(()=>recipe.assertNativeDarwinDependencies(base,request.lock,plan.arch,true),/esbuild/);
  delete snapshot['node_modules/not-x64'];writeFileSync(hidden,JSON.stringify({packages:snapshot}));
  assert.throws(()=>recipe.assertNativeDarwinDependencies(base,request.lock,plan.arch,false),/not-x64/);
});

test('material identity covers bytes and executable modes; staged dependency hardlinks become ordinary files',t=>{
  const {parent}=fixture(t), source=join(parent,'installed'), target=join(parent,'staged');mkdirSync(source);
  const native=join(source,'native');writeFileSync(native,'inert binary placeholder');chmodSync(native,0o755);
  linkSync(native,join(source,'wrapper'));symlinkSync('wrapper',join(source,'alias'));
  const expected=recipe.nativeDarwinMaterialDigest(source);
  recipe.copyNativeDarwinDependencies(source,target);
  assert.equal(recipe.nativeDarwinMaterialDigest(target),expected);
  assert.equal(readlinkSync(join(target,'alias')),'wrapper');
  assert.equal(lstatSync(join(target,'native')).nlink,1);
  assert.equal(lstatSync(join(target,'wrapper')).nlink,1);
  chmodSync(join(target,'native'),0o644);
  assert.notEqual(recipe.nativeDarwinMaterialDigest(target),expected);
  chmodSync(join(target,'native'),0o755);
  writeFileSync(join(target,'native'),'changed binary placeholder');
  assert.notEqual(recipe.nativeDarwinMaterialDigest(target),expected);
});

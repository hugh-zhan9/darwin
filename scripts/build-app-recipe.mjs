import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { chmodSync, closeSync, constants, copyFileSync, cpSync, lchmodSync, lstatSync, mkdirSync, openSync, opendirSync, readFileSync, readlinkSync, readSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';

const bundleEntries=Object.freeze({
  'bin/darwin':'bin/darwin.mjs','bin/cli':'src/cli.mjs','bin/pi-worker':'src/agents/pi-worker.mjs',
  'bin/attachment-worker':'src/attachment-worker.mjs','bin/evolution-worker':'src/evolution-worker.mjs',
});
export function appBundleOptions(root, code) {
  return { metafile:true, absWorkingDir:root, entryPoints:bundleEntries, outdir:code, outExtension:{'.js':'.mjs'}, bundle:true, packages:'external',
    platform:'node', format:'esm', target:'node24', minify:true, keepNames:true, sourcemap:false, legalComments:'eof', define:{GOD_BUNDLED:'true'} };
}
export function assertAppBundleInputs(metafile) {
  for (const path of ['src/workitems.mjs', 'src/sources/github.mjs', 'src/sources/meegle.mjs', 'src/sources/index.mjs', 'src/sources/cli.mjs', 'src/sources/contract.ts',
    'src/agents/discovery.mjs', 'src/agents/history-metadata.mjs', 'src/agents/history-reader.mjs', 'src/agents/context-health.mjs',
    'src/history.mjs', 'src/chat-continuity.mjs', 'src/continuity-management.mjs', 'src/continuity-owners.mjs',
    'packages/god-core/continuity.mjs', 'packages/god-core/continuity-execution.mjs', 'packages/god-core/native-check-profile.mjs',
    'packages/god-workflow/continuity.mjs', 'packages/god-workflow/room/continuity.mjs']) {
    if (!Object.hasOwn(metafile.inputs,path)) throw new Error(`Missing bundled runtime module: ${path}`);
  }
}
export function appLauncherArguments(root, contents) {
  return [
    ['-O2','-Wall','-Wextra','-Werror',join(root,'scripts/app-launcher.c'),'-o',join(contents,'MacOS/darwin')],
    ['-fobjc-arc','-fmodules','-O2','-Wall','-Wextra','-Werror','-framework','Cocoa','-framework','WebKit','-framework','UserNotifications',
      join(root,'packages/god-desktop/main.m'),'-o',join(contents,'MacOS/darwin-desktop')],
  ];
}
export function appInfoPlist(version) {
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>CFBundleIdentifier</key><string>dev.god.gateway</string>
<key>CFBundleName</key><string>Darwin</string>
<key>CFBundleDisplayName</key><string>Darwin</string>
<key>CFBundleExecutable</key><string>darwin</string>
<key>CFBundleIconFile</key><string>DarwinFinch.icns</string>
<key>CFBundlePackageType</key><string>APPL</string>
<key>CFBundleShortVersionString</key><string>${version}</string>
<key>CFBundleVersion</key><string>${version}</string>
<key>LSUIElement</key><false/>
<key>NSAppTransportSecurity</key><dict><key>NSAllowsLocalNetworking</key><true/><key>NSExceptionDomains</key><dict><key>127.0.0.1</key><dict><key>NSExceptionAllowsInsecureHTTPLoads</key><true/></dict></dict></dict>
<key>CFBundleURLTypes</key><array><dict><key>CFBundleURLName</key><string>dev.god.gateway</string><key>CFBundleURLSchemes</key><array><string>darwin</string><string>god</string></array></dict></array>
</dict></plist>\n`;
}

const MiB=1024*1024, appCode='Contents/Resources/app';
const sourceDirs=new Set(['src','bin','packages','scripts','assets']);
const sourceRoots=new Set([...sourceDirs,'package.json','package-lock.json']);
const materialKeys=['recipe','node','cache','archives','clang','sdk'];
const recipeId='darwin-native-unsigned/v1';
const oid=s=>typeof s==='string' && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(s);
const hex=s=>typeof s==='string' && /^[0-9a-f]{64}$/.test(s);
const sha=bytes=>createHash('sha256').update(bytes).digest('hex');
const pathKey=path=>path.normalize('NFC').toLowerCase();
const localPath=path=>typeof path==='string' && path.length<=1024 && path.split('/').every(part=>part && part!=='.' && part!=='..' && pathKey(part)!=='.git' && !/[\\\u0000-\u001f\u007f�]/.test(part));
const canonicalPath=path=>typeof path==='string' && isAbsolute(path) && resolve(path)===path;
const within=(root,path)=>path===root || path.startsWith(root+sep);
const need=(ok,part)=>{if(!ok)throw Error(`Native Darwin recipe: ${part}`);};
const order=(a,b)=>a<b?-1:a>b?1:0;

// The launch environment supplies all paths, pins and the explicit timestamp.
// This calculation does not inspect the cwd, clock, ambient npm config or Git.
export function planNativeDarwinRecipe(request) {
  const {source,workspace,nodeRoot,cacheSeed,clang,sdk,commit,tree,builtAt,nodeVersion,arch,deploymentTarget}=request;
  const paths=[source,workspace,nodeRoot,cacheSeed,clang,sdk];
  need(paths.every(canonicalPath) && paths.every((p,i)=>paths.every((q,j)=>i===j || !within(p,q))),'fixed input/workspace paths');
  need(oid(commit) && oid(tree) && commit.length===tree.length,'commit/tree identity');
  const epoch=Date.parse(builtAt);
  need(typeof builtAt==='string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(builtAt) && Number.isFinite(epoch) && new Date(epoch).toISOString()===builtAt,'builtAt UTC');
  const version=typeof request.version==='string' && request.version.replace(/^v/,'');
  need(/^\d{1,10}\.\d{1,10}\.\d{1,10}(?:-(?:alpha|beta|rc)\.\d{1,8})?$/.test(version),'version');
  need(typeof nodeVersion==='string' && /^v24\.\d+\.\d+$/.test(nodeVersion) && ['arm64','x64'].includes(arch) &&
    typeof deploymentTarget==='string' && /^\d{1,2}\.\d{1,2}$/.test(deploymentTarget),'native toolchain');
  need(request.materials && materialKeys.every(key=>hex(request.materials[key])),'material identities');
  const materials=Object.fromEntries(materialKeys.map(key=>[key,request.materials[key]]));
  const {readerVersion,executionModes}=request.runtimeCompatibility??{};
  need(Number.isSafeInteger(readerVersion) && readerVersion>0 && Array.isArray(executionModes) && executionModes.length>0 && executionModes.length<=32 &&
    executionModes.every(mode=>typeof mode==='string' && /^[a-z0-9-]+\/v[1-9][0-9]*$/.test(mode)) && new Set(executionModes).size===executionModes.length,'runtime compatibility identity');
  const runtimeCompatibility={readerVersion,executionModes:[...executionModes].sort(order)};
  need(Array.isArray(request.sourceFiles) && request.sourceFiles.length>0 && request.sourceFiles.length<=512,'source file limit');
  const sourceFiles=request.sourceFiles.map(row=>{
    const {path,mode,sha256}=row??{};
    need(localPath(path) && (path.includes('/')?sourceDirs.has(path.split('/')[0]):path==='package.json'||path==='package-lock.json') &&
      (mode==='100644'||mode==='100755') && hex(sha256),'source identity');
    return {path,mode,sha256};
  }).sort((a,b)=>order(a.path,b.path));
  need(new Set(sourceFiles.map(row=>pathKey(row.path))).size===sourceFiles.length &&
    new Set(sourceFiles.map(row=>row.path.split('/')[0])).size===sourceRoots.size,'complete source identity');
  const {sourcePath,sourceSha256,gitMode,installedPath}=request.assertion??{};
  const matches=Object.keys(bundleEntries).find(name=>installedPath===`${appCode}/${name}.mjs`);
  need(matches && sourceFiles.some(row=>row.path===sourcePath && row.sha256===sourceSha256 && row.mode===gitMode) &&
    /\.(?:cjs|mjs|js)$/.test(sourcePath),'assertion source or installed bundle');
  const assertion={sourcePath,sourceSha256,gitMode,installedPath};
  const inputs={recipeId,commit,tree,builtAt,version,nodeVersion,arch,deploymentTarget,materials,runtimeCompatibility,sourceFiles,assertion};
  const build=sha(JSON.stringify(inputs)); // recipe and input identity, not final executable bytes
  const workingSource=join(workspace,'source'), app=join(workspace,'Darwin.app'), contents=join(app,'Contents'), code=join(app,appCode);
  const node=join(nodeRoot,'bin/node'), npm=join(nodeRoot,'lib/node_modules/npm/bin/npm-cli.js');
  const cache=join(workspace,'cache');
  const install=(label,mode)=>({bin:node,cwd:join(workspace,label),args:[npm,'ci','--offline','--ignore-scripts=false','--no-audit','--no-fund',
    '--include=optional',mode,'--install-strategy=hoisted',`--cache=${cache}`,'--userconfig=/dev/null','--globalconfig=/dev/null']});
  const launchers=appLauncherArguments(workingSource,contents).map(args=>({bin:clang,cwd:workingSource,args:[
    '-arch',arch==='x64'?'x86_64':arch,'-isysroot',sdk,`-mmacosx-version-min=${deploymentTarget}`,`-ffile-prefix-map=${workspace}=/darwin-build`,
    '-Wl,-no_uuid','-Wl,-no_adhoc_codesign',...(args.includes('-fmodules')?[`-fmodules-cache-path=${join(workspace,'modules')}`]:[]),...args,
  ]}));
  return {...inputs,source,workspace,nodeRoot,cacheSeed,clang,sdk,build,workingSource,app,contents,code,cache,node,
    bundleOptions:appBundleOptions(workingSource,code), assertionEntry:bundleEntries[matches],
    commands:{tools:install('tools','--include=dev'),production:install('production','--omit=dev'),launchers},
    env:{PATH:`${join(nodeRoot,'bin')}:/usr/bin:/bin`,HOME:join(workspace,'home'),TMPDIR:join(workspace,'tmp'),TZ:'UTC',LC_ALL:'C',
      npm_config_offline:'true',npm_config_cache:cache,npm_config_userconfig:'/dev/null',npm_config_globalconfig:'/dev/null',
      COPYFILE_DISABLE:'1',SOURCE_DATE_EPOCH:String(Math.floor(epoch/1000))},
  };
}

function directory(path) {
  need(realpathSync.native(path)===path && lstatSync(path).isDirectory(),'canonical directory');
}
function regular(path,max,label) {
  const stat=lstatSync(path);
  need(stat.isFile() && stat.nlink===1 && stat.size<=max && realpathSync.native(path)===path,label);
  return stat;
}
function scan(root,visit) {
  directory(root);
  const names=new Set();let count=0;
  function recurse(parent,relativeDir,depth) {
    need(depth<=32,'input depth');
    const dir=opendirSync(parent);
    try{
      for(let entry;(entry=dir.readSync());){
        const rel=relativeDir+entry.name, key=pathKey(rel), path=join(parent,entry.name);
        need(++count<=100000 && localPath(rel) && !names.has(key),'input paths');names.add(key);
        const st=lstatSync(path);
        visit(rel,path,st);
        if(st.isDirectory())recurse(path,rel+'/',depth+1);
      }
    }finally{dir.closeSync();}
  }
  recurse(root,'',0);
}

// Re-read actual immutable input bytes; a manifest with no corresponding
// files, a dirty working tree, or a previous build is not an input source.
export function inspectNativeDarwinSource(plan, stage) {
  const expected=new Map(plan.sourceFiles.map(row=>[row.path,row]));
  const parents=new Set();
  for(const path of expected.keys())for(let dir=dirname(path);dir!=='.';dir=dirname(dir))parents.add(dir);
  const data=new Map();let total=0;
  scan(plan.source,(rel,path,stat)=>{
    if(stat.isDirectory()){need(parents.has(rel),`source directory ${rel}`);return;}
    const row=expected.get(rel);
    need(row && stat.isFile() && stat.nlink===1 && (stat.mode&0o7777)===Number.parseInt(row.mode.slice(-3),8) &&
      stat.size<=8*MiB && (total+=stat.size)<=64*MiB,`source ${rel}`);
    const bytes=readFileSync(path);
    need(bytes.length===stat.size && sha(bytes)===row.sha256,`source ${rel} bytes`);
    if(rel==='package.json'||rel==='package-lock.json')data.set(rel,bytes);
    expected.delete(rel);
    if(stage){const to=join(stage,rel);mkdirSync(dirname(to),{recursive:true});writeFileSync(to,bytes,{flag:'wx',mode:Number.parseInt(row.mode.slice(-3),8)});}
  });
  need(!expected.size,'source omitted files');
  const [packageBytes,lockBytes]=['package.json','package-lock.json'].map(name=>data.get(name));
  const pkg=JSON.parse(packageBytes), lock=JSON.parse(lockBytes);
  need(pkg.version===plan.version && lock.lockfileVersion===3 && lock.packages?.['']?.version===pkg.version &&
    typeof pkg.name==='string' && pkg.name===lock.packages[''].name,'version/lock identity');
  return {packageBytes,lockBytes,lock};
}

function hashFile(path,buffer) {
  const h=createHash('sha256'), fd=openSync(path,constants.O_RDONLY|constants.O_NOFOLLOW);
  try{
    for(let n;(n=readSync(fd,buffer,0,buffer.length,null));)h.update(buffer.subarray(0,n));
    return h.digest('hex');
  }finally{closeSync(fd);}
}

// Used by the deployment preparer as well as the recipe. Inputs must already
// be independently authenticated (Node release, npm archive/lock associations)
// and exposed as exclusive read-only mounts outside candidate control.
export function nativeDarwinMaterialDigest(root) {
  const members=[], buffer=Buffer.allocUnsafe(MiB);
  scanMaterial(root,(rel,path,type,mode,target,size)=>{
    members.push(type==='d'?[rel,type,mode]:type==='l'?[rel,type,mode,target]:[rel,type,mode,size,hashFile(path,buffer)]);
  });
  const h=createHash('sha256').update('darwin-native-material/v1\n');
  for(const member of members.sort((a,b)=>order(a[0],b[0])))h.update(JSON.stringify(member)).update('\n');
  return h.digest('hex');
}

function scanMaterial(root,visit){
  let total=0;
  scan(root,(rel,path,stat)=>{
    const mode=stat.mode&0o777;
    need(!(stat.mode&0o7000) && !rel.split('/').at(-1).startsWith('._'),'material mode or sidecar');
    if(stat.isDirectory()){visit(rel,path,'d',mode);return;}
    if(stat.isSymbolicLink()){
      const target=readlinkSync(path);
      need(!isAbsolute(target) && within(root,resolve(dirname(path),target)) && within(root,realpathSync.native(path)) &&
        !/[\\\u0000-\u001f\u007f�]/.test(target),'material link');
      visit(rel,path,'l',mode,target);return;
    }
    need(stat.isFile() && stat.size<=512*MiB && (total+=stat.size)<=4096*MiB,'material bounds');
    visit(rel,path,'f',mode,null,stat.size);
  });
}

// esbuild's npm lifecycle may hard-link its installed wrapper to the native
// binary. Both names must be shipped, but as ordinary independent ZIP members.
export function copyNativeDarwinDependencies(source,target){
  mkdirSync(target,{mode:0o700});
  const dirs=[[target,lstatSync(source).mode&0o777]];
  scanMaterial(source,(rel,path,type,mode,link)=>{
    const to=join(target,rel);
    if(type==='d'){mkdirSync(to,{mode:0o700});dirs.push([to,mode]);}
    else if(type==='l'){
      symlinkSync(link,to);
      if((lstatSync(to).mode&0o777)!==mode)lchmodSync(to,mode);
    }else{copyFileSync(path,to,constants.COPYFILE_EXCL);chmodSync(to,mode);}
  });
  for(const [dir,mode] of dirs.reverse())chmodSync(dir,mode);
}

function applies(values,actual) {
  if(values===undefined)return true;
  need(Array.isArray(values) && values.every(value=>typeof value==='string'),'lock platform selectors');
  return !values.includes('!'+actual) && (!values.some(value=>!value.startsWith('!')) || values.includes(actual));
}
function lockedNativePackages(lock,arch,tools) {
  need(lock?.lockfileVersion===3 && lock.packages?.[''],'lock format');
  const entries=Object.entries(lock.packages);
  need(entries.length<=8192,'lock entry limit');
  const selected=new Map();
  for(const [path,pkg] of entries){
    if(!path)continue;
    if(!applies(pkg.os,'darwin') || !applies(pkg.cpu,arch) || (!tools && pkg.dev===true))continue;
    need(localPath(path) && /^(?:node_modules\/(?:@[^/]+\/)?[^/]+)(?:\/node_modules\/(?:@[^/]+\/)?[^/]+)*$/.test(path) &&
      pkg.link!==true && !pkg.inBundle && !pkg.libc && typeof pkg.version==='string' && typeof pkg.resolved==='string' &&
      pkg.resolved.startsWith('https://'),`lock package ${path}`);
    selected.set(path,pkg.version);
  }
  return selected;
}

export function assertNativeDarwinDependencies(cwd,lock,arch,tools) {
  const selected=lockedNativePackages(lock,arch,tools), installedFile=join(cwd,'node_modules/.package-lock.json');
  regular(installedFile,8*MiB,'installed npm lock');
  const {packages}=JSON.parse(readFileSync(installedFile));
  need(packages && typeof packages==='object' && !Array.isArray(packages),'installed npm lock');
  for(const [path,version] of selected){
    need(Object.hasOwn(packages,path) && packages[path]?.version===version,`installed npm lock ${path}`);
    const file=join(cwd,path,'package.json');
    regular(file,8*MiB,`installed package ${path}`);
    need(JSON.parse(readFileSync(file)).version===version,`installed package ${path}`);
  }
  need(Object.keys(packages).length===selected.size,'unexpected installed packages');
}

// Metafile keys are relative to esbuild's absWorkingDir; bind only the
// requested fixed output and its actual on-disk bytes. Presence in the global
// input set or contribution to a different output is not evidence.
export function inspectNativeDarwinAssertion(plan,metafile) {
  const assertion=plan.assertion, file=join(plan.app,assertion.installedPath), key=relative(plan.workingSource,file);
  const output=metafile?.outputs?.[key], stat=regular(file,8*MiB,'assertion output file');
  need(output?.entryPoint===plan.assertionEntry && output.bytes===stat.size && stat.size>0,'assertion output');
  const bytesInOutput=output.inputs?.[assertion.sourcePath]?.bytesInOutput;
  need(Object.hasOwn(metafile.inputs??{},assertion.sourcePath) && Number.isSafeInteger(bytesInOutput) &&
    bytesInOutput>0 && bytesInOutput<=stat.size,'assertion source contribution');
  const input=join(plan.workingSource,assertion.sourcePath), buffer=Buffer.allocUnsafe(MiB);
  const source=regular(input,8*MiB,'assertion input file');
  need(metafile.inputs[assertion.sourcePath].bytes===source.size && (source.mode&0o7777)===Number.parseInt(assertion.gitMode.slice(-3),8) &&
    hashFile(input,buffer)===assertion.sourceSha256,'assertion input bytes/mode');
  return {...assertion,outputSha256:hashFile(file,buffer),bytesInOutput,outputBytes:stat.size};
}

export function nativeDarwinManifest(plan,assertion) {
  const sourceFiles=Object.fromEntries(plan.sourceFiles.map(({path,sha256})=>[path,sha256]));
  return {buildFormat:3,buildRecipe:recipeId,runtimeCompatibility:plan.runtimeCompatibility,
    sourceDigest:sha(JSON.stringify(sourceFiles)),sourceFiles,appId:'dev.god.gateway',version:plan.version,revision:plan.commit,
    tree:plan.tree,dirty:false,build:plan.build,platform:'darwin',arch:plan.arch,node:plan.nodeVersion,builtAt:plan.builtAt,assertion};
}

function run(plan,{bin,args,cwd},label) {
  const result=spawnSync(bin,args,{cwd,env:plan.env,encoding:'utf8',timeout:5*60*1000,maxBuffer:8*MiB});
  need(!result.error && result.status===0 && result.signal===null,`${label} failed (${result.error?.code??result.status??result.signal})`);
  return result.stdout;
}
const esbuildInvocation=`import {pathToFileURL} from 'node:url';
const {default: esbuild}=await import(pathToFileURL(process.argv[1]));
const result=await esbuild.build(JSON.parse(process.argv[2]));
if(result.metafile)process.stdout.write(JSON.stringify(result.metafile));`;
function runEsbuild(plan,engine,options,label) {
  return run(plan,{bin:plan.node,cwd:plan.workspace,args:['--input-type=module','--eval',esbuildInvocation,'--',engine,JSON.stringify(options)]},label);
}

// This is a pinned low-level recipe, not either deployment's entrypoint. Each
// deployer-owned entrypoint must establish OS confinement and use its own empty
// workspace and the same approved read-only sources/tools. Nothing here signs,
// runs a built app, claims an isolated launch, or accepts a builder's receipt.
export function stageUnsignedNativeDarwinApp(request) {
  const plan=planNativeDarwinRecipe(request);
  need(process.platform==='darwin' && process.arch===plan.arch && process.umask()===0o022,'Darwin host/architecture/umask');
  directory(plan.workspace);
  const work=opendirSync(plan.workspace);
  try{need(!work.readSync(),'workspace must be fresh');}finally{work.closeSync();}
  directory(plan.sdk); // SDK identity is also pinned and enforced by deployment admission.
  need(nativeDarwinMaterialDigest(plan.nodeRoot)===plan.materials.node && nativeDarwinMaterialDigest(plan.cacheSeed)===plan.materials.cache,'material tree identity');
  regular(plan.clang,512*MiB,'compiler file');
  need(hashFile(plan.clang,Buffer.allocUnsafe(MiB))===plan.materials.clang,'compiler identity');
  mkdirSync(plan.workingSource);
  const {packageBytes,lockBytes,lock}=inspectNativeDarwinSource(plan,plan.workingSource);
  lockedNativePackages(lock,plan.arch,true);
  for(const dir of [plan.env.HOME,plan.env.TMPDIR])mkdirSync(dir,{mode:0o700});
  cpSync(plan.cacheSeed,plan.cache,{recursive:true,force:false,errorOnExist:true,verbatimSymlinks:true});
  need(run(plan,{bin:plan.node,args:['--version'],cwd:plan.workspace},'Node version').trim()===plan.nodeVersion,'Node version changed');
  for(const [label,step] of Object.entries({tools:plan.commands.tools,production:plan.commands.production})){
    mkdirSync(step.cwd);
    writeFileSync(join(step.cwd,'package.json'),packageBytes,{flag:'wx'});
    writeFileSync(join(step.cwd,'package-lock.json'),lockBytes,{flag:'wx'});
    // The ordinary recipe relies on the pinned packages' lifecycle steps (e.g.
    // esbuild). They run only under the separately granted offline OS role.
    run(plan,step,`${label} offline npm ci`);
    need(readFileSync(join(step.cwd,'package-lock.json')).equals(lockBytes),`${label} lock changed`);
    assertNativeDarwinDependencies(step.cwd,lock,plan.arch,label==='tools');
  }
  // The npm processes must not substitute a staged source before compilation.
  inspectNativeDarwinSource({...plan,source:plan.workingSource});
  mkdirSync(plan.app);
  const resources=join(plan.contents,'Resources'), tools=join(plan.commands.tools.cwd,'node_modules');
  for(const dir of [join(plan.contents,'MacOS'),join(resources,'runtime'),join(plan.code,'licenses'),join(plan.code,'ui/licenses')])mkdirSync(dir,{recursive:true});
  copyNativeDarwinDependencies(join(plan.commands.production.cwd,'node_modules'),join(plan.code,'node_modules'));
  writeFileSync(join(plan.code,'package.json'),packageBytes,{flag:'wx'});
  writeFileSync(join(plan.code,'package-lock.json'),lockBytes,{flag:'wx'});
  for(const [from,to] of [
    [join(plan.workingSource,'assets/DarwinFinch.icns'),join(resources,'DarwinFinch.icns')],
    [join(plan.workingSource,'src/feishu/HERMES-LICENSE'),join(plan.code,'licenses/HERMES-LICENSE')],
    [join(plan.workingSource,'src/feishu/SOURCE.md'),join(plan.code,'licenses/HERMES-SOURCE.md')],
    [plan.node,join(resources,'runtime/node')],[join(plan.nodeRoot,'LICENSE'),join(resources,'runtime/LICENSE')],
    [join(plan.workingSource,'packages/god-ui/index.html'),join(plan.code,'ui/index.html')],
    [join(tools,'mermaid/LICENSE'),join(plan.code,'ui/licenses/mermaid-LICENSE')],
    [join(tools,'dompurify/LICENSE'),join(plan.code,'ui/licenses/dompurify-LICENSE')],
    [join(tools,'dompurify/LICENSE-MPL'),join(plan.code,'ui/licenses/dompurify-LICENSE-MPL')],
  ])copyFileSync(from,to,constants.COPYFILE_EXCL);
  chmodSync(join(resources,'runtime/node'),0o755);
  const engine=join(tools,'esbuild/lib/main.js');regular(engine,8*MiB,'esbuild entry');
  runEsbuild(plan,engine,{absWorkingDir:plan.workingSource,entryPoints:['packages/god-ui/main.jsx'],bundle:true,format:'esm',platform:'browser',
    target:['chrome110','safari16'],outdir:join(plan.code,'ui'),entryNames:'app',minify:true,legalComments:'none',
    define:{'process.env.NODE_ENV':'"production"'},nodePaths:[tools]},'UI build');
  for(const name of ['index.html','app.js','app.css'])need(regular(join(plan.code,'ui',name),64*MiB,'UI output').size>0,'UI output');
  const metafile=JSON.parse(runEsbuild(plan,engine,plan.bundleOptions,'runtime bundle'));
  assertAppBundleInputs(metafile);
  need(Object.keys(metafile.inputs).every(path=>plan.sourceFiles.some(file=>file.path===path)),'unreviewed runtime bundle input');
  for(const name of Object.keys(bundleEntries))need(regular(join(plan.code,name+'.mjs'),64*MiB,'runtime output').size>0,'runtime output');
  const assertion=inspectNativeDarwinAssertion(plan,metafile);
  for(const launcher of plan.commands.launchers){
    run(plan,launcher,'native launcher');
    const stat=regular(launcher.args.at(-1),64*MiB,'launcher output');
    need(stat.size>0 && (stat.mode&0o111),'launcher output');
  }
  const manifest=nativeDarwinManifest(plan,assertion);
  writeFileSync(join(plan.code,'build.json'),JSON.stringify(manifest,null,2)+'\n',{flag:'wx'});
  writeFileSync(join(plan.contents,'Info.plist'),appInfoPlist(plan.version),{flag:'wx'});
  return {app:plan.app,build:plan.build,assertion};
}

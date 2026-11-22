import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { crc32 } from 'node:zlib';
import { workbenchFixture } from './workbench.mjs';
import { fingerprint } from '../../src/evolution-policy.mjs';
import { deliveryRepositoryDigest } from '../../src/delivery-evolution-policy.mjs';
import { runtimeCompatibility } from '../../packages/god-core/runtime-compat.mjs';
import { Store } from '../../src/store.mjs';
import { loadConfig } from '../../src/config.mjs';
import { godApplicationDigest } from '../../src/evolution-release.mjs';

const quote=value=>"'"+value.replaceAll("'","'\\''")+"'";
const binary=bytes=>`printf '%b' '${[...bytes].map(n=>'\\0'+n.toString(8).padStart(3,'0')).join('')}'`;
const launcher='Contents/MacOS/darwin',codeRoot='Contents/Resources/app',runtime='Contents/Resources/runtime/node';
const bundledAssertion=codeRoot+'/bin/darwin.mjs';
// Stored ZIP fixture produced using only Bash builtins inside the existing
// sandbox. The dynamic commit is part of the same manifest as in build-app.
const bundlePrefix='/* fixture build */\n';
const fixtureBundle=text=>Buffer.from(bundlePrefix+text);
function darwinZipBuild(source, fixed, mode, assets) {
  const app='Darwin.app/', node=readFileSync('/usr/bin/true');
  const cached='const value = 0;\n', goodCode=fixtureBundle(fixed), code=mode==='cached-bundle'?fixtureBundle(cached):goodCode;
  const lock=Buffer.from('{}\n'), worker='export const worker = 1;\n', ui=['index.html','app.js','app.css'].map(name=>[name,Buffer.from(name+'\n')]);
  const actualWorker=mode==='cached-worker'?worker.replace('1','0'):worker;
  const actualUI=ui.map(([name,bytes])=>[name,mode==='cached-ui' && name==='app.js'?Buffer.from('cached app.js\n'):bytes]);
  const placeholder='0'.repeat(40), buildPath=codeRoot+'/build.json';
  function manifest(bundle, workerBytes, uiFiles, reviewedSource){
    const build=createHash('sha256').update('darwin.mjs').update(bundle).update('worker.mjs').update(workerBytes).update(lock).update(node);
    for(const [name,bytes] of uiFiles)build.update(name).update(bytes);
    const sourceFiles=Object.fromEntries([[source,fingerprint(reviewedSource)],...assets.map(([path,bytes])=>[path,fingerprint(bytes)])]);
    return {buildFormat:2,sourceFiles,sourceDigest:fingerprint(JSON.stringify(sourceFiles)),runtimeCompatibility,appId:'dev.god.gateway',
      version:'1.2.3',dirty:false,platform:process.platform,arch:process.arch,build:build.update(node).digest('hex')};
  }
  const directories=['','Contents/','Contents/MacOS/','Contents/Resources/','Contents/Resources/runtime/',codeRoot+'/',codeRoot+'/bin/',
    codeRoot+'/ui/',codeRoot+'/node_modules/',codeRoot+'/node_modules/fixture/'];
  const binaries=[launcher,runtime,'Contents/MacOS/darwin-desktop'];
  const dependency=codeRoot+'/node_modules/fixture/index.js', dependencyBytes='exports.value = 1;\n';
  // The fixture's pinned reference has a known full layout. It never consumes
  // the writable ZIP assembly or its metadata. The reviewed assertion is read
  // from the actual staged input at reference execution time.
  const referenceMembers=[
    ...directories.map(name=>[(app+name).replace(/\/$/,''),0o040000,0o755,null]),
    ...binaries.map(name=>[app+name,0o100000,0o755,fingerprint(node)]),
    [app+bundledAssertion,0o100000,0o644,null],
    [app+codeRoot+'/bin/worker.mjs',0o100000,0o644,fingerprint(worker)],
    [app+codeRoot+'/package-lock.json',0o100000,0o644,fingerprint(lock)],
    ...ui.map(([name,bytes])=>[app+codeRoot+'/ui/'+name,0o100000,0o644,fingerprint(bytes)]),
    [app+dependency,0o100000,0o644,fingerprint(dependencyBytes)],
    [app+buildPath,0o100000,0o644,fingerprint(manifest(goodCode,worker,ui,fixed))],
  ].sort(([a],[b])=>a<b?-1:a>b?1:0);
  const contentsDigest=fingerprint(referenceMembers.map(member=>JSON.stringify(member)+'\n').join(''));
  const metadata=JSON.stringify({...manifest(code,actualWorker,actualUI,mode==='wrong-reviewed-source'?'different reviewed source':fixed),
    revision:placeholder,builtAt:'2026-11-21T18:21:39.000Z'});
  const entries=[];
  const add=(name,mode,data,variable)=>entries.push([Buffer.from(app+name),mode,Buffer.from(data),variable]);
  for(const name of directories)add(name,0o40755,'');
  for(const name of binaries)add(name,0o100755,node);
  add(bundledAssertion,0o100644,code,'bundle');
  add(codeRoot+'/bin/worker.mjs',0o100644,actualWorker);add(codeRoot+'/package-lock.json',0o100644,lock);
  for(const [name,bytes] of actualUI)add(codeRoot+'/ui/'+name,0o100644,bytes);
  if(mode!=='missing-member')add(dependency,0o100644,dependencyBytes);
  if(mode==='extra-member')add(codeRoot+'/node_modules/fixture/stale.js',0o100644,'exports.value = 0;\n');
  add(codeRoot+'/ui/._app.js',0o100644,'fixture AppleDouble metadata');
  add(buildPath,0o100644,metadata,'manifest');
  const local=[], central=[];let offset=0, centralSize=0;
  for(const [name,mode,data,variable] of entries){
    const crc=crc32(data), n=data.length;
    const l=Buffer.alloc(30);l.writeUInt32LE(0x04034b50);l.writeUInt16LE(20,4);l.writeUInt32LE(crc,14);l.writeUInt32LE(n,18);l.writeUInt32LE(n,22);l.writeUInt16LE(name.length,26);
    const c=Buffer.alloc(46);c.writeUInt32LE(0x02014b50);c.writeUInt16LE(0x314,4);c.writeUInt16LE(20,6);c.writeUInt32LE(crc,16);c.writeUInt32LE(n,20);c.writeUInt32LE(n,24);c.writeUInt16LE(name.length,28);c.writeUInt32LE((mode<<16)>>>0,38);c.writeUInt32LE(offset,42);
    const record=(header,at)=>variable ? [binary(header.subarray(0,at)),`crc_le "$${variable}"`,binary(Buffer.concat([header.subarray(at+4),name]))] : [binary(Buffer.concat([header,name]))];
    local.push(...record(l,14),variable ? `printf %s "$${variable}"` : binary(data));central.push(...record(c,16));
    offset+=l.length+name.length+n;centralSize+=c.length+name.length;
  }
  const end=Buffer.alloc(22);end.writeUInt32LE(0x06054b50);end.writeUInt16LE(entries.length,8);end.writeUInt16LE(entries.length,10);end.writeUInt32LE(centralSize,12);end.writeUInt32LE(offset,16);
  const [before,after]=metadata.split(placeholder);
  const staged=assets.length ? `[[ ! -e .git && ! -e local-only && ! -x assets/DarwinFinch.icns && -x scripts/fixture-build.sh ]]
IFS= read -r -n 4 icon < assets/DarwinFinch.icns
[[ "$icon" == icns && $(<scripts/fixture-build.sh) == 'tracked build input' ]]` : '';
  const generate=`${staged}
printf -v bundle '%s%s\\n' ${quote(bundlePrefix)} "$(<${source})"`;
  const pack=`${generate}
${mode==='cached-bundle' ? 'bundle='+quote(code.toString()) : ''}
IFS= read -r request < "$3" || :
[[ "$request" == *'"snapshot":"git-tree","dirty":false'* && "$request" == *'"version":"v1.2.3"'* ]]
[[ "$request" =~ \\"tree\\":\\"[a-f0-9]{40}\\" ]]
[[ "$request" =~ \\"commit\\":\\"([a-f0-9]{40})\\" ]]
manifest=${quote(before)}"\${BASH_REMATCH[1]}"${quote(after)}
crc_le(){
  local text=$1 i j value shift byte crc=4294967295
  for ((i=0;i<\${#text};i++)); do
    printf -v value '%d' "'\${text:i:1}"
    (( crc ^= value )) || :
    for ((j=0;j<8;j++)); do (( crc=(crc>>1)^((crc&1)*3988292384) )) || :; done
  done
  (( crc ^= 4294967295 )) || :
  for shift in 0 8 16 24; do printf -v byte '%03o' "$((crc>>shift&255))"; printf '%b' "\\0$byte"; done
}
{
${[...local,...central,binary(end)].join('\n')}
} > package`;
  const reference=mode==='single-file-reference'?`${generate}\nprintf %s "$bundle"`:`${generate}
[[ "$bundle" == ${quote(goodCode.toString())} ]]
IFS= read -r request < "$3" || :
[[ "$request" =~ \\"commit\\":\\"([a-f0-9]{40})\\" ]]; commit=\${BASH_REMATCH[1]}
[[ "$request" =~ \\"tree\\":\\"([a-f0-9]{40})\\" ]]; tree=\${BASH_REMATCH[1]}
[[ "$request" =~ \\"version\\":\\"(v1\\.2\\.3)\\" ]]; version=\${BASH_REMATCH[1]}
[[ "$request" =~ \\"inputsDigest\\":\\"([a-f0-9]{64})\\" ]]; inputs=\${BASH_REMATCH[1]}
printf '%s\\n' '{"schema":"delivery-formal-archive/v1","nonce":"'"$2"'","commit":"'"$commit"'","tree":"'"$tree"'","version":"'"$version"'","inputsDigest":"'"$inputs"'","contentsDigest":"${contentsDigest}"}'
printf %s "$bundle"`;
  return {pack,reference,entries};
}

export function preparePublicationFixture(f,kind,initialMode,{github=false,instance=false,runtimeOrigin}={}) {
  const darwin=kind==='darwin';
  const root=f.repo, file=darwin?'src/helper.cjs':'helper.cjs', scratch=join(f.dir,'scratch'), destination=join(f.dir,darwin?'Darwin.app':'installed.cjs');
  const old='const value = ;\n', fixed=runtimeOrigin?'module.exports = 1;\n':'const value = 1;\n';
  mkdirSync(scratch,{mode:0o700});
  if(darwin)mkdirSync(dirname(join(root,file)));
  const assets=initialMode==='large-git-input' ? [
    ['assets/DarwinFinch.icns',readFileSync(new URL('../../assets/DarwinFinch.icns',import.meta.url)),0o644],
    ['scripts/fixture-build.sh',Buffer.from('tracked build input\n'),0o755],
  ] : [];
  for(const [path,bytes,mode] of assets){
    mkdirSync(dirname(join(root,path)),{recursive:true});writeFileSync(join(root,path),bytes,{mode});
  }
  writeFileSync(join(root,file),old);
  const buildInputs=[file,...assets.map(([path])=>path)];
  f.git(['add',...buildInputs]);f.git(['commit','-qm','bad helper']);
  if(assets.length){
    writeFileSync(join(root,'local-only'),'untracked work');
    writeFileSync(join(root,'assets/DarwinFinch.icns'),'working copy only');
  }
  const base=f.git(['rev-parse','HEAD']), releaseRef='refs/heads/formal';
  if(initialMode.startsWith('activation-failure')){
    if(darwin){
      for(const [name,mode,data] of darwinZipBuild(file,old,'ok',[]).entries){
        const path=join(f.dir,name.toString());
        if((mode&0o170000)===0o040000)mkdirSync(path,{mode:mode&0o777});
        else if(!path.endsWith('._app.js')){
          const bytes=path.endsWith('/build.json')?data.toString().replace('0'.repeat(40),base).replace('"1.2.3"','"1.2.2"'):data;
          writeFileSync(path,bytes,{mode:mode&0o777});
        }
      }
    }else writeFileSync(destination,old,{mode:0o755});
  }
  f.git(['update-ref',releaseRef,base]);
  const write=(name,script)=>{const entry=join(f.dir,name);writeFileSync(entry,script,{mode:0o500});return {entry,sha256:fingerprint(script)};};
  const candidate=(changes,artifacts=[])=>`printf '%s' '{"schema":"delivery-candidate/v1","nonce":"'"$2"'","changes":'${quote(JSON.stringify(changes))}',"artifacts":'${quote(JSON.stringify(artifacts))}'}'`;
  const build=darwin?darwinZipBuild(file,fixed,initialMode,assets):{pack:`printf '%s\\n' "$(<helper.cjs)" > package`,reference:'exit 1'};
  const executor=write('builder',`#!/bin/bash\nset -eu\ncase "$1" in\nrepair) ${candidate([{path:file,text:fixed}])};;\nverify) [[ $(<${file}) == ${quote(fixed.trim())} ]]; ${candidate([])};;\nbuild) ${candidate([],[{name:'prerequisite',base64:Buffer.from(fixed).toString('base64')}])};;\nformal-bundle)\n${build.reference}\n;;\nformal-build)\n${build.pack}\n;;\n*) exit 1;;\nesac\n`);
  const reviewCheck=runtimeOrigin?`[[ $(<${file}) == ${quote(fixed.trim())} ]]\n`:'';
  const reviewer=write('reviewer',`#!/bin/bash\nset -eu\n[[ "$1" == review ]]\n${reviewCheck}IFS= read -r request < "$3" || :\n[[ "$request" =~ \\"snapshotId\\":\\"([a-f0-9]{64})\\" ]]\nprintf '%s' '{"schema":"delivery-review/v1","nonce":"'"$2"'","review":{"snapshotId":"'"\${BASH_REMATCH[1]}"'","verdict":"pass","summary":"private review","findings":[]}}'\n`);
  const adapter=readFileSync(new URL('./delivery-evolution-publication-provider.mjs',import.meta.url),'utf8');
  const fixture=write('provider.mjs',`#!${realpathSync(process.execPath)}\n${adapter}\nawait provider(${JSON.stringify(f.dir)},...process.argv.slice(2));\n`);
  const target={sourceProject:'p',project:'p',type:kind,targetId:'registered-helper',repositoryRoot:root,repositoryDigest:deliveryRepositoryDigest(f.config,'p',root),
    allowedPaths:[file],repair:true,executor:{...executor,kind:'macos-seatbelt/v1',scratchRoot:scratch},reviewer:{...reviewer,kind:'macos-seatbelt/v1',scratchRoot:scratch},buildInputs:[file],artifactNames:['prerequisite']};
  const binding={targetId:target.targetId,sourceProject:'p',remoteId:'local-branch-fixture',channelId:'local-channel-fixture',instanceId:'local-instance-fixture',
    releaseRef,expectedOldHead:base,version:'v1.2.3',buildInputs,branch:fixture,channel:fixture,instance:{...fixture,destination,assertionPath:darwin?bundledAssertion:file,
      ...(darwin&&{launcher,codeRoot,runtime,serviceId:'private-darwin'})}};
  if(github){
    delete target.buildInputs;delete target.artifactNames;
    binding.kind='github';binding.remote='ssh://git@github.com/fixture/approved.git';
    for(const key of ['remoteId','channelId','branch','channel',...(!instance?['instanceId','instance','version','buildInputs']:[])])delete binding[key];
  }
  target.publications=[{...(github?{kind:binding.kind,remote:binding.remote}:{remoteId:binding.remoteId,channelId:binding.channelId,instanceId:binding.instanceId}),releaseRef,bindingDigest:fingerprint(binding)}];
  f.config.appId=f.store.identity.accountId;f.config.configPath=join(f.dir,'owner.json');
  f.config.allowedGroupIds=[];f.config.socketPath=join(f.dir,'unused.sock');
  f.config.deliveryEvolution={enabled:true,observeProjects:['p'],targets:[target],formalPublications:[binding]};
  const saveConfig=(config=f.config)=>writeFileSync(f.config.configPath,JSON.stringify(config),{mode:0o600});
  saveConfig();
  // The generic fixture opens Store before it has a config file. Give this
  // private database the normal startup scope before creating any delivery.
  const startup=new Store(join(f.dir,'startup'),loadConfig(f.config.configPath,{},false));
  try {
    const {value}=startup.db.prepare("SELECT value FROM metadata WHERE key='scope'").get();
    f.store.db.prepare("UPDATE metadata SET value=? WHERE key='scope'").run(value);
  } finally {startup.close();}
  const mode=value=>writeFileSync(join(f.dir,'mode'),value,{mode:0o600});mode(initialMode);
  writeFileSync(join(f.dir,'calls'),'');
  const providerPolicy={repo:root,stateDir:f.config.stateDir,destination,launcher:darwin?join(destination,launcher):destination,runtimeOrigin,
    ...(darwin&&{codeRoot:join(destination,codeRoot),runtime:join(destination,runtime),assertion:join(destination,bundledAssertion),
      ...(initialMode.startsWith('activation-failure')&&{priorManifestDigest:godApplicationDigest(destination)})})};
  writeFileSync(join(f.dir,'provider.json'),JSON.stringify(providerPolicy),{mode:0o600});
  return {base,releaseRef,destination,binding,target,file,old,fixed,mode,saveConfig,
    callsLog:()=>readFileSync(join(f.dir,'calls'),'utf8').split('\n').filter(Boolean)};
}

export async function publicationFixture(t,kind='plugin',initialMode='ok',options) {
  const f=workbenchFixture(t), fixture=preparePublicationFixture(f,kind,initialMode,options);
  const p=f.w.project('p');f.w.saveProject('p',p.revision,{...p,verificationCommands:[[realpathSync(process.execPath),'--check',fixture.file]]});
  let d=await f.start();await f.finish(d.id);d=await f.finish(d.id);
  await f.w.decide(d.id,{expectedRevision:d.revision,approveImplementation:true,note:'fixture',requestKey:crypto.randomUUID()});await f.w.idle();
  await f.finish(d.id);await f.gateway.idle();
  const obs=f.store.deliveryFindings.list(d.id).items.find(o=>o.actual==='exit:1');
  const routed=f.gateway.deliveryAttribution.routing.route(obs.evidenceRef,'tool');
  await f.gateway.idle();
  return {...f,...fixture,ref:routed.repairRef,
    finding:()=>f.store.deliveryFindings.finding(routed.id),ops:()=>f.store.deliveryFindings.operations(routed.repairRef),tick:()=>f.gateway.evolution.tick()};
}

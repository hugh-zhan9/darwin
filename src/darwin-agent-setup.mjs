import * as fs from 'node:fs';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { basename, dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { readDarwinNativeConfig } from './darwin-native-config.mjs';
import { describeDarwinModel } from './darwin-chat-http.mjs';

const usage='darwin agent setup [--config PATH] [--allow-local | --trust-default]';
const providerPattern=/^[A-Za-z][A-Za-z0-9_-]{0,63}$/;
const maxBytes=64*1024;
const stamp=s=>[s.dev,s.ino,s.size,s.mtimeNs,s.ctimeNs].join(':');
const plain=value=>value&&Object.getPrototypeOf(value)===Object.prototype;
const die=message=>{throw new Error(message);};
function git(directory,args,{literal=true}={}){
  return spawnSync('/usr/bin/git',['--no-optional-locks',...(literal?['--literal-pathspecs']:[]),'-C',directory,...args],{
    env:{PATH:'/usr/bin:/bin',LANG:'C',GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:'/dev/null',
      GIT_OPTIONAL_LOCKS:'0',GIT_TERMINAL_PROMPT:'0',GIT_ALLOW_PROTOCOL:''},timeout:2000,maxBuffer:8192,encoding:'utf8',
  });
}

function checkLocation(path){
  const directory=dirname(path), item=basename(path);
  let canonical;
  try{canonical=fs.realpathSync(directory);}catch(error){
    if(error.code==='ENOENT')die('缺少配置目录。请先准备私人 config.json，再运行 darwin agent setup --config PATH。');
    throw error;
  }
  if(canonical!==directory)die('配置目录不能经由符号链接。');
  const dir=fs.lstatSync(directory);
  if(!dir.isDirectory()||dir.uid!==process.getuid()||dir.mode&0o022)
    die('配置目录必须由当前用户拥有且不能由其他用户写入。');
  const root=git(directory,['rev-parse','--show-toplevel']);
  if(root.error)die('无法核实配置文件的 Git 跟踪状态。');
  if(root.status!==0) {
    if(!/not a git repository/.test(root.stderr))die('无法核实配置文件的 Git 跟踪状态。');
    return null;
  }
  const tracked=git(directory,['ls-files','--stage','-z','--',item]);
  const ignored=git(directory,['check-ignore','-q','--','./'+item],{literal:false});
  if(tracked.status!==0||tracked.stdout||ignored.status!==0)
    die('不写 Git 已跟踪或未忽略的配置；请使用私人目录下的配置。');
  return root.stdout.trimEnd();
}

function snapshot(path) {
  checkLocation(path);
  let fd;
  try {fd=fs.openSync(path,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW|fs.constants.O_NONBLOCK);}
  catch(error){
    if(error.code==='ENOENT')die('缺少配置文件。请先在私人目录创建 JSON 配置，填写已存在的私有 stateDir，再运行 darwin agent setup --config PATH。裸启动使用当前目录；显式项目命令可另行配置 projects。');
    throw error;
  }
  try {
    const st=fs.fstatSync(fd,{bigint:true});
    if(!st.isFile()||st.nlink!==1n||st.uid!==BigInt(process.getuid())||(st.mode&0o022n)||st.size>BigInt(maxBytes))
      die('配置必须是本用户拥有的独立普通文件，且不能由其他用户写入。');
    const buffer=Buffer.alloc(Number(st.size)+1);
    let used=0;
    while(used<buffer.length){
      const n=fs.readSync(fd,buffer,used,buffer.length-used,used);
      if(!n)break;
      used+=n;
    }
    if(used!==Number(st.size)||stamp(st)!==stamp(fs.fstatSync(fd,{bigint:true}))||stamp(st)!==stamp(fs.lstatSync(path,{bigint:true})))
      die('未读取到稳定配置。');
    let config;
    try{config=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(buffer.subarray(0,used)));}
    catch{die('现有配置不是有效的 JSON，不会覆写。');}
    if(!plain(config)||config.modelProviders!==undefined&&!plain(config.modelProviders))
      die('现有模型配置格式无法保留，不会覆写。');
    return {config,identity:stamp(st)};
  } finally {fs.closeSync(fd);}
}

function validate({provider,id,baseUrl,apiKeyEnv,allowLocal,config}){
  if(!providerPattern.test(provider)||['constructor','prototype','__proto__'].includes(provider))
    die('供应商简称无效。');
  const previous=config.modelProviders?.[provider];
  if(previous!==undefined&&!plain(previous))die('此供应商原配置无法保留，未覆盖。');
  if(previous&&Object.hasOwn(previous,'apiKey'))
    die('此供应商使用私有文件内联凭据；请在原私有配置中修改，不要把密钥输入设置向导。');
  const existing=previous?.models??[];
  if(!Array.isArray(existing))die('此供应商原模型列表无法保留，未覆盖。');
  const isLocal=baseUrl.startsWith('http://')&&allowLocal===true;
  const providerConfig={...previous,baseUrl,models:existing.some(model=>model?.id===id)?existing:[...existing,{id}]};
  if(apiKeyEnv)providerConfig.apiKeyEnv=apiKeyEnv;
  else delete providerConfig.apiKeyEnv;
  if(isLocal)providerConfig.allowLocal=true;
  else delete providerConfig.allowLocal;
  const selection={provider,id};
  const next={...config,modelProviders:{...config.modelProviders,[provider]:providerConfig},defaultModel:selection};
  let description;
  try{description=describeDarwinModel(next);}catch{
    die('模型 ID、Base URL、环境变量名或模型列表无效。仅显式 --allow-local 允许字面回环 HTTP；不要输入密钥。');
  }
  let endpointChanged=false;
  try{endpointChanged=Boolean(previous)&&describeDarwinModel({...config,selectedModel:{provider,id:existing[0]?.id}}).destination!==description.destination;}
  catch{endpointChanged=Boolean(previous)&&previous.baseUrl!==baseUrl;}
  return {next,description,endpointChanged,isLocal};
}

function save(path,initial,config){
  const directory=dirname(path);
  const lock=join(directory,'.'+basename(path)+'.darwin-setup.lock');
  const repo=checkLocation(path);
  const stagingBase=repo?dirname(repo):directory;
  if(repo) {
    const owner=fs.lstatSync(stagingBase);
    const outside=git(stagingBase,['rev-parse','--show-toplevel']);
    if(!owner.isDirectory()||owner.uid!==process.getuid()||owner.mode&0o022||
      owner.dev!==fs.statSync(directory).dev||outside.error||!/not a git repository/.test(outside.stderr))
      die('无法在 Git 工作树之外准备原子保存；请使用私人目录下的配置。');
  }
  const tmp=join(stagingBase,'.darwin-setup-'+randomUUID());
  let lockFd;
  try{lockFd=fs.openSync(lock,'wx',0o600);}
  catch(error){if(error.code==='EEXIST')die('另一个配置操作正在运行或未正常退出。未覆盖。');throw error;}
  try {
    const serialized=JSON.stringify(config,null,2)+'\n';
    if(Buffer.byteLength(serialized)>maxBytes)die('保存后的配置太大。');
    const fd=fs.openSync(tmp,'wx',0o600);
    try{fs.writeFileSync(fd,serialized);fs.fsyncSync(fd);}
    finally{fs.closeSync(fd);}
    if(snapshot(path).identity!==initial.identity)die('配置自预览以来已修改，未覆盖；请重开设置。');
    fs.renameSync(tmp,path);
    const fdDir=fs.openSync(directory,fs.constants.O_DIRECTORY|fs.constants.O_RDONLY);
    try{fs.fsyncSync(fdDir);}finally{fs.closeSync(fdDir);}
  }finally{
    try{fs.unlinkSync(tmp);}catch(error){if(error.code!=='ENOENT')throw error;}
    fs.closeSync(lockFd);fs.unlinkSync(lock);
  }
}

export async function runAgentSetup(args,defaultConfig,{input=process.stdin,output=process.stdout,
  print=message=>console.log(message),ask:injected}={}){
  if(args.length===1&&['--help','help'].includes(args[0])){print(usage);return;}
  let allowLocal=false,trustDefault=false,configArg;
  for(let i=0;i<args.length;i++){
    if(args[i]==='--trust-default'&&!trustDefault){trustDefault=true;continue;}
    if(args[i]==='--allow-local'&&!allowLocal){allowLocal=true;continue;}
    if(args[i]==='--config'&&configArg===undefined&&args[i+1]&&!args[i+1].startsWith('--')){configArg=args[++i];continue;}
    die(usage);
  }
  if(trustDefault&&allowLocal)die(usage);
  if(!injected&&(!input.isTTY||!output.isTTY))die('模型设置需要在本机交互式终端运行。');
  const path=resolve(configArg??defaultConfig);
  const initial=snapshot(path);
  const controller=new AbortController();
  const rl=injected?null:createInterface({input,output});
  const stop=()=>controller.abort();
  rl?.once('close',stop);rl?.once('SIGINT',stop);
  const ask=injected??(async prompt=>{
    try{return await rl.question(prompt,{signal:controller.signal});}
    catch(error){if(controller.signal.aborted)return null;throw error;}
  });
  try{
    if(trustDefault){
      let description;
      try{description=describeDarwinModel(readDarwinNativeConfig(path,{requirePrivate:true}));}
      catch{die('默认模型或私有配置无法确认；未授予直接发送权限。');}
      const {selection:{provider,id},destination,binding}=description;
      print('仅信任此默认模型：'+JSON.stringify({provider,id,destination}));
      const text='允许裸 darwin 按 Enter 直接把主动键入的文字发给上述地址？同一窗口仅延续不涉及工具的纯聊天；项目文件、历史工具结果及新地址仍另行确认。不测试连接。[输入 yes] ';
      if((await ask(text))?.trim()!=='yes'||controller.signal.aborted){print('未保存。');return;}
      save(path,initial,{...initial.config,trustedChatRecipient:{provider,id,binding}});
      print('已保存此模型和地址的直接输入确认。未发送请求。');
      return {provider,id};
    }
    const fields=['供应商简称（例如 openai）：','模型 ID：','OpenAI 兼容 Base URL（例如 https://api.openai.com/v1，不含密钥）：','密钥所在环境变量名（例如 OPENAI_API_KEY，勿输入值；无密钥的本机回环可留空）：'];
    const answers=[];
    for(const field of fields){
      const answer=await ask(field);
      if(answer===null||answer===undefined)return;
      answers.push(answer.trim());
    }
    const [provider,id,baseUrl,apiKeyEnv]=answers;
    const {next,description,endpointChanged,isLocal}=validate({
      provider,id,baseUrl,apiKeyEnv,allowLocal,config:initial.config,
    });
    print('即将保存：'+JSON.stringify({provider,id,baseUrl,destination:description.destination,...(apiKeyEnv?{apiKeyEnv}:{}),...(isLocal?{allowLocal:true}:{})}));
    if(endpointChanged)print('将更改该供应商的端点，本供应商的其他已登记模型也使用新端点。');
    if((await ask('仅保存本机配置，不测试连接。确认？[输入 yes] '))?.trim()!=='yes'||controller.signal.aborted){print('未保存。');return;}
    save(path,initial,next);
    print('已保存默认模型。'+(apiKeyEnv?'请设置上述环境变量后重新打开 Darwin；':'请重新打开 Darwin；')+'未发送模型请求。');
    return {provider,id};
  }finally{rl?.close();}
}

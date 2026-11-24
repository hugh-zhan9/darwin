import { closeSync, constants, lstatSync, openSync, readSync, readdirSync, fstatSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

export const chatSlashCommands=['/exit','/quit','/help','/status','/clear','/model','/skills','/mcp','/effort','/fork','/resume','/context','/diff','/agents','/logs'];
const validName=/^[A-Za-z0-9][A-Za-z0-9_.-]{0,79}$/;
const maxPreviewBytes=8192;
function preview(path){
  const fd=openSync(path,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
  try {
    const stat=fstatSync(fd);
    if(!stat.isFile()||stat.nlink!==1)throw new Error('Not a skill file');
    const bytes=Buffer.alloc(maxPreviewBytes);
    const size=readSync(fd,bytes);
    return bytes.subarray(0,size).toString('utf8')+(stat.size>size?'\n（预览到此截断。）':'');
  } finally {closeSync(fd);}
}
export const localChatAssets={
  skills(name,home=homedir()){
    let dir;
    const intro='Darwin 本机技能（只供预览，未加载到 Agent 或发给模型）：';
    let entries;
    try {
      dir=join(realpathSync(resolve(home)),'.darwin','skills');
      if(realpathSync(dir)!==dir)return intro+'目录不是普通目录。';
      if(!lstatSync(dir).isDirectory())return intro+'目录不是普通目录。';
      entries=readdirSync(dir,{withFileTypes:true})
        .filter(entry=>entry.isDirectory()&&validName.test(entry.name))
        .map(entry=>entry.name).sort().filter(item=>{
          try{return lstatSync(join(dir,item,'SKILL.md')).isFile();}catch{return false;}
        });
    } catch(error){return intro+(error.code==='ENOENT'?'无。':'无法读取。');}
    if(name!==undefined){
      if(!entries.includes(name))return '没有找到可预览的本机技能。';
      try{
        const base=join(dir,name);
        if(!lstatSync(base).isDirectory()||realpathSync(base)!==base)throw new Error('Not a skill directory');
        return intro+' '+name+'\n'+preview(join(base,'SKILL.md'));
      }catch{return '无法读取此技能预览。';}
    }
    return intro+'\n'+(entries.length?entries.slice(0,100).join('\n')+
      (entries.length>100?'\n（只显示前 100 项，可用 /skills show 名称直接预览。）':''):'无。');
  },
  mcp(config){
    const names=config&&typeof config==='object'&&!Array.isArray(config)?
      Object.keys(config).filter(name=>validName.test(name)&&config[name]&&
        typeof config[name]==='object'&&!Array.isArray(config[name])).sort():[];
    return 'Darwin 本机 config.json：'+(names.length?'声明 '+names.slice(0,100).join('、')+
      (names.length>100?'（只显示前 100 项）':'')+'。':'未声明 MCP 服务。')+
      '\n当前 Agent 未连接 MCP；不会启用服务，也不会读取约定或其他 Agent 的配置。';
  },
};

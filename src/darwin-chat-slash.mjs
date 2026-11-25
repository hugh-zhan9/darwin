import { closeSync, constants, lstatSync, openSync, readSync, readdirSync, fstatSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

export const chatSlashCommands=['/exit','/quit','/help','/status','/clear','/model','/skills','/mcp','/effort','/fork','/resume','/context','/diff','/agents','/logs','/permissions','/details'];
const validName=/^[A-Za-z0-9][A-Za-z0-9_.-]{0,79}$/;
const maxPreviewBytes=8192;
function preview(path){
  const fd=openSync(path,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
  try {
    const stat=fstatSync(fd);
    if(!stat.isFile()||stat.nlink!==1)throw new Error('Not a skill file');
    const bytes=Buffer.alloc(maxPreviewBytes);
    const size=readSync(fd,bytes);
    return bytes.subarray(0,size).toString('utf8')+(stat.size>size?'\n(Preview truncated.)':'');
  } finally {closeSync(fd);}
}
export const localChatAssets={
  skills(name,home=homedir()){
    let dir;
    const intro='Local Darwin skills (preview only; not loaded or sent to the model): ';
    let entries;
    try {
      dir=join(realpathSync(resolve(home)),'.darwin','skills');
      if(realpathSync(dir)!==dir)return intro+'Not a regular directory.';
      if(!lstatSync(dir).isDirectory())return intro+'Not a regular directory.';
      entries=readdirSync(dir,{withFileTypes:true})
        .filter(entry=>entry.isDirectory()&&validName.test(entry.name))
        .map(entry=>entry.name).sort().filter(item=>{
          try{return lstatSync(join(dir,item,'SKILL.md')).isFile();}catch{return false;}
        });
    } catch(error){return intro+(error.code==='ENOENT'?'None.':'Unable to read.');}
    if(name!==undefined){
      if(!entries.includes(name))return 'No matching local skill.';
      try{
        const base=join(dir,name);
        if(!lstatSync(base).isDirectory()||realpathSync(base)!==base)throw new Error('Not a skill directory');
        return intro+' '+name+'\n'+preview(join(base,'SKILL.md'));
      }catch{return 'Unable to preview this skill.';}
    }
    return intro+'\n'+(entries.length?entries.slice(0,100).join('\n')+
      (entries.length>100?'\n(First 100 only; use /skills show name to preview.)':''):'None.');
  },
  mcp(config){
    const names=config&&typeof config==='object'&&!Array.isArray(config)?
      Object.keys(config).filter(name=>validName.test(name)&&config[name]&&
        typeof config[name]==='object'&&!Array.isArray(config[name])).sort():[];
    return 'Local Darwin config.json: '+(names.length?'Declared: '+names.slice(0,100).join(', ')+
      (names.length>100?' (first 100 only)':'')+'.':'No MCP servers declared.')+
      '\nMCP is not connected. No servers are started and no scheduled-task or other agent configuration is read.';
  },
};

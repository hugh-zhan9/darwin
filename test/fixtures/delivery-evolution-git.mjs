import assert from 'node:assert/strict';
import { execFile, execFileSync, spawnSync } from 'node:child_process';

export const git = (root, ...args) => execFileSync('/usr/bin/git', ['-C', root, ...args], {encoding:'utf8'}).trim();

export function fixtureGit(remote,bare,requests) {
  return async (args,cwd='/',{launched,released}={})=>{
    const pushing=args.includes('push');
    if(args.includes('ls-remote') || pushing)assert.ok(args.includes(remote),'fixture refuses any unrecognized network target');
    const argv=['-c','core.hooksPath=/dev/null',...args.map(arg=>arg===remote?bare:arg)];
    const options={cwd,encoding:'utf8',env:{PATH:'/usr/bin:/bin',LC_ALL:'C',GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:'/dev/null',GIT_ALLOW_PROTOCOL:'file'}};
    if(pushing)return new Promise((resolve,reject)=>{
      let launchError;
      const child=execFile('/bin/sh',['-c','IFS= read -r ready && [ "$ready" = ready ] && exec /usr/bin/git "$@"','git',...argv],options,(error,stdout)=>{
        if(launchError)reject(launchError);
        else if(error && typeof error.code!=='number')reject(error);
        else resolve({status:error?.code??0,stdout});
      });
      child.stdin.on('error',error=>{launchError??=error;});
      try{
        launched(child.pid);
        child.stdin.end('ready\n');
        released();
        requests.push(args);
      }catch(error){launchError=error;child.stdin.end();}
    });
    requests.push(args);
    const result=spawnSync('/usr/bin/git',argv,options);
    assert.ifError(result.error);
    return {status:result.status,stdout:result.stdout};
  };
}

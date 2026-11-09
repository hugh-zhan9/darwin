import {statfsSync} from 'node:fs';
import {basename} from 'node:path';
import {WorkbenchError} from './errors.mjs';
export const MIN_GO_BUILD_DISK=3n*1024n**3n;
export function availableDisk(cwd){const value=statfsSync(cwd,{bigint:true});return value.bavail*value.bsize;}
export function checkBuildDisk(argv,cwd,readSpace=availableDisk){
 if(!['agent-go','go'].includes(basename(argv[0]))||!['build','test','vet'].includes(argv[1]))return;
 if(basename(argv[0])==='go')throw new WorkbenchError('go_entry_required','本机 Go 重任务必须使用 agent-go 入口，不能直接执行 go build/test/vet。');
 const free=readSpace(cwd);
 if(free<MIN_GO_BUILD_DISK)throw new WorkbenchError('build_disk_low',`当前可用磁盘约 ${(Number(free)/1024**3).toFixed(2)} GiB，低于 Go 重验证要求的 3 GiB。业务实现已保留；释放空间后可继续原验证，尚未执行的检查不会记为通过。`);
}

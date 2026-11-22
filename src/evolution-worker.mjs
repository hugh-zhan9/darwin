import { fileURLToPath } from 'node:url';
import { realpathSync } from 'node:fs';
import { executeEvolutionInstallation, readReleaseJson } from './evolution-release.mjs';
import { executeFormalInstallation } from './delivery-evolution-instance.mjs';

// Every child command stays in this worker's detached process group. A surviving
// command descendant therefore keeps recovery fenced even after this Node exits.
if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    if (process.argv.length !== 3) throw new Error('安装 worker 参数无效。');
    const requestPath=process.argv[2];
    if(readReleaseJson(requestPath)?.formal===true)await executeFormalInstallation(requestPath);
    else await executeEvolutionInstallation(requestPath);
  } catch {
    // No automatic replay. The parent retains the launch evidence as unknown.
    process.exitCode = 1;
  }
}

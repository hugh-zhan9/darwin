import { fileURLToPath } from 'node:url';
import { realpathSync } from 'node:fs';
import { executeEvolutionInstallation } from './evolution-release.mjs';

// Every child command stays in this worker's detached process group. A surviving
// command descendant therefore keeps recovery fenced even after this Node exits.
if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    if (process.argv.length !== 3) throw new Error('安装 worker 参数无效。');
    await executeEvolutionInstallation(process.argv[2]);
  } catch {
    // No automatic replay. The parent retains the launch evidence as unknown.
    process.exitCode = 1;
  }
}

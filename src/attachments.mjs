import { Worker } from 'node:worker_threads';
import { extname } from 'node:path';

export const MAX_INPUT_FILE = 10 * 1024 * 1024;
const allowed = new Set(['.txt', '.log', '.csv', '.tsv', '.md', '.json', '.yaml', '.yml', '.xml', '.pdf', '.docx', '.xlsx']);
export function validateAttachment(file) {
  if (!file || typeof file.name !== 'string' || !allowed.has(extname(file.name).toLowerCase()) || /[/\\\x00-\x1f\x7f]/.test(file.name) || Buffer.byteLength(file.name) > 240) throw new Error('支持 PDF、DOCX、XLSX、CSV 和文本/日志附件；文件名须有效。');
  if (!Buffer.isBuffer(file.bytes) || !file.bytes.length || file.bytes.length > MAX_INPUT_FILE) throw new Error('附件必须非空且单个不超过 10 MiB。');
}
export function extractAttachment(file, { signal, timeoutMs = 15000 } = {}) {
  validateAttachment(file);
  signal?.throwIfAborted();
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL('./attachment-worker.mjs', import.meta.url), {
      workerData: { name: file.name, bytes: file.bytes }, env: {}, stdout: true, stderr: true,
      resourceLimits: { maxOldGenerationSizeMb: 128, maxYoungGenerationSizeMb: 16 },
    });
    worker.stdout.resume(); worker.stderr.resume();
    let settled = false;
    const finish = (error, result) => {
      if (settled) return; settled = true; clearTimeout(timer); signal?.removeEventListener('abort', abort);
      void worker.terminate(); error ? reject(error) : resolve(result);
    };
    const abort = () => finish(new Error('附件解析已取消，未提交 Agent。'));
    const timer = setTimeout(() => finish(new Error('附件解析超时，未提交 Agent。')), timeoutMs);
    signal?.addEventListener('abort', abort, { once: true });
    worker.once('message', result => result.error ? finish(new Error('附件无法解析；请检查格式、加密或解压后大小。')) : finish(null, result));
    worker.once('error', () => finish(new Error('附件解析失败或资源超限，未提交 Agent。')));
    worker.once('exit', () => finish(new Error('附件解析进程提前退出。')));
  });
}

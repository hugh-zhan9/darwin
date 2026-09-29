import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, chmodSync, readFileSync, writeFileSync, existsSync, unlinkSync, rmdirSync, mkdtempSync, renameSync, readdirSync, lstatSync } from 'node:fs';
import { join, dirname } from 'node:path';

function inspect(path) { try { return lstatSync(path); } catch (error) { if (error.code === 'ENOENT') return null; throw error; } }

export function alive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 1) return false;
  try { process.kill(pid, 0); return true; } catch (error) { if (error.code === 'ESRCH') return false; throw error; }
}

// A separate, empty database is an OS-released mutex, never a business store.
export function mutex(path) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  if (inspect(path) && (!inspect(path).isFile() || inspect(path).nlink !== 1)) throw new Error('互斥锁路径不是独立普通文件，未修改。');
  const db = new DatabaseSync(path);
  chmodSync(path, 0o600);
  try { db.exec('BEGIN EXCLUSIVE'); }
  catch { db.close(); throw new Error('另一个 god 进程正在运行或操作服务，请稍后再试。'); }
  let closed = false;
  return () => { if (!closed) { closed = true; db.exec('ROLLBACK'); db.close(); } };
}

export function acquireInstance(dir) {
  const releaseMutex = mutex(join(dir, 'instance-mutex.sqlite'));
  const lock = join(dir, 'instance.lock');
  try {
    if (inspect(lock)) {
      if (!lstatSync(lock).isDirectory() || lstatSync(lock).isSymbolicLink()) throw new Error('实例锁不是普通目录，未清理。');
      const names = readdirSync(lock);
      if (!names.includes('pid') || names.some(name => !['pid', 'ready.json'].includes(name) || !lstatSync(join(lock, name)).isFile() || lstatSync(join(lock, name)).nlink !== 1)) throw new Error('实例锁结构不符合预期，未清理。');
      const pid = Number(readFileSync(join(lock, 'pid'), 'utf8').trim());
      if (!Number.isSafeInteger(pid) || pid <= 1) throw new Error('实例锁 PID 无效；请人工核对原进程，未清理锁。');
      if (alive(pid)) throw new Error(`状态目录被进程 ${pid} 占用；请先停止原网关。`);
      if (readdirSync(lock).some(name => !['pid', 'ready.json'].includes(name))) throw new Error('实例锁包含未知文件，未清理。');
      for (const name of readdirSync(lock)) unlinkSync(join(lock, name));
      rmdirSync(lock);
    }
    // Publish a complete PID marker; a crash before rename never leaves an empty lock.
    const pending = mkdtempSync(join(dir, '.instance-'));
    writeFileSync(join(pending, 'pid'), String(process.pid), { mode: 0o600 });
    renameSync(pending, lock);
    return {
      ready() { writeFileSync(join(lock, 'ready.json'), JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() }), { mode: 0o600 }); },
      release() {
        try {
          if (Number(readFileSync(join(lock, 'pid'), 'utf8')) === process.pid) {
            if (existsSync(join(lock, 'ready.json'))) unlinkSync(join(lock, 'ready.json'));
            unlinkSync(join(lock, 'pid')); rmdirSync(lock);
          }
        } finally { releaseMutex(); }
      },
    };
  } catch (error) { releaseMutex(); throw error; }
}

import { constants, readdirSync, mkdirSync, lstatSync, realpathSync, openSync, closeSync, fstatSync, readSync, writeFileSync, fsyncSync, unlinkSync } from 'node:fs';
import { join, relative, isAbsolute, sep } from 'node:path';
import { randomUUID, createHash } from 'node:crypto';

const digest = bytes => createHash('sha256').update(bytes).digest('hex');
export class FileCache {
  constructor({ store, config, now = Date.now }) {
    Object.assign(this, { store, config, now });
    this.root = join(store.dir, '.god-cache');
    mkdirSync(this.root, { recursive: true, mode: 0o700 });
    this.identity = lstatSync(this.root);
    if (!this.identity.isDirectory() || this.identity.isSymbolicLink()) throw new Error('缓存目录必须是独立目录。');
    this.root = realpathSync(this.root);
    for (const project of Object.values(config.projects ?? {})) {
      const path = relative(this.root, realpathSync(project));
      if (!path || (!isAbsolute(path) && path !== '..' && !path.startsWith(`..${sep}`))) throw new Error('项目目录不能位于附件缓存内。');
    }
    // A crash after fsync but before SQLite registration leaves only an unreferenced UUID file.
    const known = new Set(this.store.cachedFiles().map(file => file.id));
    for (const name of readdirSync(this.root)) {
      if (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(name) || known.has(name)) continue;
      const path = join(this.root, name), stat = lstatSync(path);
      if (stat.isFile() && !stat.isSymbolicLink() && stat.nlink === 1) unlinkSync(path);
    }
  }
  check() {
    const stat = lstatSync(this.root);
    if (!stat.isDirectory() || stat.isSymbolicLink() || stat.ino !== this.identity.ino || stat.dev !== this.identity.dev) throw new Error('缓存目录已变化。');
  }
  put({ name, bytes }, target, runId = null) {
    this.check(); this.prune();
    if (!Buffer.isBuffer(bytes) || !bytes.length || bytes.length > 30_000_000 || typeof name !== 'string' || !name || /[/\\\x00-\x1f\x7f]/.test(name) || Buffer.byteLength(name) > 240) throw new Error('附件无效。');
    if (this.store.cachedFiles().reduce((sum, file) => sum + file.size, 0) + this.store.inputBytes() + bytes.length > (this.config.cacheMaxBytes ?? 1073741824)) throw new Error('附件缓存容量不足，未保存新文件。');
    const row = { id: randomUUID(), name, size: bytes.length, hash: digest(bytes), target: this.store.targetKey(target), runId, expiresAt: this.now() + (this.config.retentionDays ?? 7) * 86400000 };
    const path = join(this.root, row.id);
    const fd = openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    try {
      try { writeFileSync(fd, bytes); fsyncSync(fd); } finally { closeSync(fd); }
      this.check(); this.store.saveCachedFile(row);
    }
    catch (error) { unlinkSync(path); throw error; }
    return row;
  }
  read(id, target) {
    this.check();
    const row = this.store.cachedFile(id);
    const run = row?.runId && this.store.runRecord(row.runId);
    if (!row || row.target !== this.store.targetKey(target) || (row.expiresAt <= this.now() && !(run && !run.endedAt))) throw new Error('附件已过期或不属于当前会话。');
    if (!/^[a-f0-9-]{36}$/.test(id)) throw new Error('缓存标识无效。');
    const fd = openSync(join(this.root, id), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile() || stat.nlink !== 1 || stat.size !== row.size || stat.size > 30_000_000) throw new Error('缓存文件已变化。');
      const bytes = Buffer.alloc(row.size);
      let offset = 0;
      while (offset < bytes.length) {
        const count = readSync(fd, bytes, offset, bytes.length - offset, offset);
        if (!count) throw new Error('缓存文件已变化。');
        offset += count;
      }
      this.check();
      if (fstatSync(fd).size !== row.size || digest(bytes) !== row.hash) throw new Error('缓存文件已变化。');
      return { name: row.name, bytes, path: join(this.root, id) };
    } finally { closeSync(fd); }
  }
  prune() {
    this.check();
    const protectedRefs=new Set(this.store.inputs().filter(input=>!this.store.canExecuteInput(input)).flatMap(input=>input.preparedRefs??[]));
    for (const row of this.store.cachedFiles()) {
      if(protectedRefs.has(row.id))continue;
      const run = row.runId && this.store.runRecord(row.runId);
      if (run && (!this.store.canExecuteRun(run) || !run.endedAt)) continue;
      if (row.expiresAt > this.now()) continue;
      try { unlinkSync(join(this.root, row.id)); } catch (error) { if (error.code !== 'ENOENT') throw error; }
      this.store.deleteCachedFile(row.id);
    }
  }
  associate(ids, runId) {
    for (const id of ids) {
      const file = this.store.cachedFile(id);
      if (!file) throw new Error('输入附件缓存已失效。');
      this.store.saveCachedFile({ ...file, runId });
    }
  }
  extend(runId, expiresAt) { for (const row of this.store.cachedFiles()) if (row.runId === runId) this.store.saveCachedFile({ ...row, expiresAt }); }
}

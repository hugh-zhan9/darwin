import { cpSync, mkdirSync, renameSync, rmSync, lstatSync, realpathSync, linkSync, unlinkSync, readdirSync, rmdirSync } from 'node:fs';
import { dirname, basename, join } from 'node:path';
import { verifyInstalledArtifacts } from './evolution-repository.mjs';
import { within } from './evolution-policy.mjs';

const present = path => { try { lstatSync(path); return true; } catch (error) { if (error.code === 'ENOENT') return false; throw error; } };
const identity = path => { const stat = lstatSync(path, { bigint: true }); return `${stat.dev}:${stat.ino}`; };
function copyPaths(request, unit, index) {
  const parent = dirname(unit.to), suffix = `.god-evolution-${request.id}-${index}`;
  return { target: unit.to, stage: join(parent, '.' + basename(unit.to) + suffix + '.new'), backup: join(parent, '.' + basename(unit.to) + suffix + '.old') };
}
export function copyEvolutionArtifacts(request, paths, write, read) {
  const journal = join(paths.dir, 'copies.json');
  if (present(journal)) throw new Error('文件安装已接收，不重放。');
  const entries = request.manifest.map((unit, index) => {
    if (unit.block) throw new Error('托管文档块必须使用提供方的治理安装器。');
    mkdirSync(dirname(unit.to), { recursive: true, mode: 0o700 });
    const parent = realpathSync(dirname(unit.to));
    if ([request.root, request.workspace, request.buildWorkspace].some(root => within(root, parent))) throw new Error('文件安装不能覆盖源代码或构建目录。');
    const existed = present(unit.to);
    const entry = { ...copyPaths(request, unit, index), existed, beforeIdentity: existed ? identity(unit.to) : null, phase: 'planned' };
    if (present(entry.stage) || present(entry.backup)) throw new Error('文件安装的暂存或备份路径已存在。');
    return entry;
  });
  // Journal precedes any target replacement; stages and backups are siblings so
  // their rename stays on the target filesystem, including symlink launchers.
  write(journal, { entries });
  for (const [index, entry] of entries.entries()) {
    cpSync(join(request.buildWorkspace, request.manifest[index].from), entry.stage, { recursive: true, force: false, errorOnExist: true, dereference: false });
    verifyInstalledArtifacts([{ ...request.manifest[index], to: entry.stage }]);
    entry.stageIdentity = identity(entry.stage); entry.phase = 'staged'; write(journal, { entries });
  }
  verifyInstalledArtifacts(request.expectedInstalled ?? []);
  for (const [index, entry] of entries.entries()) {
    verifyInstalledArtifacts((request.expectedInstalled ?? []).filter(unit => unit.to === entry.target));
    if (entry.existed) {
      if (identity(entry.target) !== entry.beforeIdentity || present(entry.backup)) throw new Error('文件安装目标身份或备份路径已变化。');
      renameSync(entry.target, entry.backup); entry.phase = 'backed_up'; write(journal, { entries });
      renameSync(entry.stage, entry.target);
    }
    else if (request.manifest[index].directory) {
      // Exclusively reserve a missing directory instead of replacing a directory
      // that appeared while this installation was waiting.
      mkdirSync(entry.target); entry.reservationIdentity = identity(entry.target); write(journal, { entries }); renameSync(entry.stage, entry.target);
    } else {
      linkSync(entry.stage, entry.target); unlinkSync(entry.stage);
    }
    entry.phase = 'published'; write(journal, { entries });
  }
  return { argv: ['god:copy'], code: 0, units: entries.length };
}
export function restoreEvolutionArtifacts(request, paths, _write, read) {
  const data = read(join(paths.dir, 'copies.json'));
  if (!data || data.entries.length !== request.manifest.length) throw new Error('缺少完整文件安装记录。');
  for (let index = data.entries.length - 1; index >= 0; index--) {
    const entry = data.entries[index], expected = copyPaths(request, request.manifest[index], index);
    if (entry.target !== expected.target || entry.stage !== expected.stage || entry.backup !== expected.backup) throw new Error('文件恢复路径已变化。');
    if (present(entry.backup)) {
      if (!entry.beforeIdentity || identity(entry.backup) !== entry.beforeIdentity) throw new Error('旧版本备份身份已变化，未恢复。');
      const previous = (request.expectedInstalled ?? []).find(unit => unit.to === entry.target && !unit.absent);
      if (previous) verifyInstalledArtifacts([{ ...previous, to: entry.backup }]);
      if (present(entry.target)) {
        if (identity(entry.target) !== entry.stageIdentity) throw new Error('安装目标不是本次发布的文件，未覆盖。');
        verifyInstalledArtifacts([{ ...request.manifest[index], to: entry.target }]); rmSync(entry.target, { recursive: true });
      }
      renameSync(entry.backup, entry.target);
    } else if (!entry.existed && present(entry.target) && entry.stageIdentity && identity(entry.target) === entry.stageIdentity) {
      verifyInstalledArtifacts([{ ...request.manifest[index], to: entry.target }]); rmSync(entry.target, { recursive: true });
    } else if (entry.existed && present(entry.target) && identity(entry.target) === entry.stageIdentity) {
      throw new Error('已发布文件缺少原版本备份，未伪报恢复。');
    } else if (!entry.existed && entry.reservationIdentity && present(entry.target) && identity(entry.target) === entry.reservationIdentity && !readdirSync(entry.target).length) {
      rmdirSync(entry.target);
    }
    if (present(entry.stage)) {
      if (identity(entry.stage) !== entry.stageIdentity) throw new Error('暂存文件身份已变化，未删除。');
      verifyInstalledArtifacts([{ ...request.manifest[index], to: entry.stage }]); rmSync(entry.stage, { recursive: true });
    }
  }
  return { argv: ['god:restore'], code: 0, units: data.entries.length };
}

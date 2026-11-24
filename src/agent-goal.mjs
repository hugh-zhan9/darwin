// Darwin owns this goal's decision and verification; Git only supplies bounded facts.
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  closeSync, constants, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync,
  readFileSync, realpathSync, renameSync, statSync, writeFileSync,
} from 'node:fs';
import { join } from 'node:path';

const commitPattern = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const runPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const maxReceiptBytes = 8 * 1024;

export function parseAgentGoal(args) {
  const [operation, ...values] = args;
  const options = {};
  if (operation === 'status') options.id = values.shift();
  const flags = operation === 'verify-head' ? ['--config', '--project', '--commit'] : ['--config'];
  for (let i = 0; i < values.length; i += 2) {
    const [key, value] = values.slice(i, i + 2);
    if (!flags.includes(key) || !value || value.startsWith('--') || Object.hasOwn(options, key))
      throw new Error('目标参数无效；使用 darwin --help 查看用法。');
    options[key] = value;
  }
  if (operation === 'status' && runPattern.test(options.id ?? '')) return { operation, id: options.id, configPath: options['--config'] };
  if (operation === 'verify-head' && /^[\w-]{1,128}$/.test(options['--project'] ?? '') && commitPattern.test(options['--commit'] ?? ''))
    return { operation, project: options['--project'], commit: options['--commit'], configPath: options['--config'] };
  throw new Error('请选择已配置项目和完整 Git 提交 ID，或填写目标运行 ID。');
}

function privateDirectory(path) {
  const entry = lstatSync(path);
  if (!entry.isDirectory() || entry.uid !== process.getuid() || (entry.mode & 0o077))
    throw new Error('目标记录目录必须是当前用户的私有目录。');
  return path;
}

function journal(stateDir, create) {
  const root = join(realpathSync(stateDir), 'agent-goals-v1');
  if (create) {
    try { mkdirSync(root, { mode: 0o700 }); }
    catch (error) { if (error.code !== 'EEXIST') throw error; }
  }
  return privateDirectory(root);
}

function checkpoint(dir, receipt) {
  const fd = openSync(join(dir, 'next.json'), 'wx', 0o600);
  try { writeFileSync(fd, JSON.stringify(receipt)); fsyncSync(fd); }
  finally { closeSync(fd); }
  renameSync(join(dir, 'next.json'), join(dir, 'receipt.json'));
}

export function readAgentGoal(stateDir, id) {
  if (!runPattern.test(id ?? '')) throw new Error('目标运行 ID 无效。');
  let receipt;
  try {
    const dir = privateDirectory(join(journal(stateDir, false), id));
    const fd = openSync(join(dir, 'receipt.json'), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const info = fstatSync(fd);
      if (!info.isFile() || info.uid !== process.getuid() || info.nlink !== 1 || (info.mode & 0o077) || info.size > maxReceiptBytes)
        throw new Error('Invalid receipt file');
      receipt = JSON.parse(readFileSync(fd, 'utf8'));
    } finally { closeSync(fd); }
  } catch { throw new Error('无法读取该目标记录；未重试任何动作。'); }
  if (receipt?.version !== 1 || receipt.id !== id) throw new Error('目标记录格式不受支持；未重试任何动作。');
  if (receipt.state === 'pending') return { ...receipt, state: 'unconfirmed', reason: '尚无最终验证回执；查看记录不会重新执行。' };
  return receipt;
}

const now = () => new Date().toISOString();
function readGit(root, args, input) {
  // No inherited Git config/env, shell, hooks, replacement objects, or missing-object fetch.
  // This interface never invokes a worktree operation that can run configured filters.
  const result = spawnSync('/usr/bin/git', ['--no-optional-locks', '-c', 'core.hooksPath=/dev/null', '-C', root, ...args], {
    shell: false, input, encoding: 'utf8', timeout: 2000, maxBuffer: maxReceiptBytes,
    env: { PATH: '/usr/bin:/bin', LANG: 'C', GIT_CONFIG_SYSTEM: '/dev/null', GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0', GIT_NO_LAZY_FETCH: '1',
      GIT_ALLOW_PROTOCOL: '', GIT_NO_REPLACE_OBJECTS: '1' },
  });
  return result.status === 0 && !result.error ? result.stdout.trimEnd() : null;
}

function snapshot(root) {
  const tree = readGit(root, ['rev-parse', '--show-toplevel']);
  if (tree !== root) return null;
  const head = readGit(root, ['rev-parse', '--verify', 'HEAD']);
  return commitPattern.test(head ?? '') ? head : null;
}

function inspectCommit(root, commit) {
  const result = readGit(root, ['cat-file', '--batch-check=%(objectname) %(objecttype)'], commit + '\n');
  if (result === commit + ' commit') return 'commit';
  if (result === commit + ' missing') return 'missing';
  if (['tag', 'tree', 'blob'].some(type => result === commit + ' ' + type)) return 'not-a-commit';
  return 'unknown';
}

function directoryIdentity(root) {
  try {
    const entry = statSync(root, { bigint: true });
    return entry.isDirectory() && realpathSync(root) === root ? `${entry.dev}:${entry.ino}` : null;
  } catch { return null; }
}

export function verifyAgentHead(config, { project, commit }, onStarted = () => {}) {
  if (!Object.hasOwn(config.projects, project) || !commitPattern.test(commit ?? '')) throw new Error('目标必须使用已配置项目和完整 Git 提交 ID。');
  const root = config.projects[project];
  const id = randomUUID();
  const dir = join(journal(config.stateDir, true), id);
  mkdirSync(dir, { mode: 0o700 });
  const receipt = {
    version: 1, id, startedAt: now(), state: 'pending',
    goal: { kind: 'verify-head', project, commit },
    nextAction: 'observe-head', evidence: [],
  };
  const save = () => checkpoint(dir, receipt);
  const finish = (state, reason) => {
    Object.assign(receipt, { state, reason, finishedAt: now(), nextAction: null });
    save();
    return receipt;
  };
  save(); // Never start without a durable identity and intent.
  onStarted(id);
  const identity = directoryIdentity(root);
  const observed = identity && snapshot(root);
  if (!observed) return finish('unconfirmed', '无法在已配置 Git 工作树根目录读到 HEAD；未核实目标。');

  receipt.evidence.push({ kind: 'head-observed', head: observed, at: now() });
  receipt.nextAction = observed === commit ? 'confirm-checkout' : 'diagnose-mismatch';
  save(); // Action is chosen from observed state, then recorded before execution.

  const object = inspectCommit(root, commit);
  const finalHead = directoryIdentity(root) === identity ? snapshot(root) : null;
  const purpose = receipt.nextAction;
  if (observed === commit && object === 'commit' && finalHead === observed && directoryIdentity(root) === identity) {
    receipt.evidence.push({ kind: 'commit-verified', commit, head: finalHead, action: purpose, at: now() });
    return finish('verified', '本机 HEAD 指向约定的提交，已确认该对象是本地提交。');
  }
  receipt.evidence.push({ kind: 'commit-inspected', commit, object, head: finalHead, action: purpose, at: now() });
  if (!finalHead || finalHead !== observed || directoryIdentity(root) !== identity)
    return finish('unconfirmed', '观察期间无法确认工作树或 HEAD 未变化；没有自动重试。');
  if (observed === commit)
    return finish('unconfirmed', 'HEAD 匹配，但未能验证本地提交对象；请先检查本地 Git 对象。');
  if (object === 'commit')
    return finish('blocked', '当前 HEAD 不符，约定提交已在本地；请核对目标工作树，Darwin 未切换。');
  if (object === 'missing')
    return finish('blocked', '当前 HEAD 不符，本地未找到约定提交；请确认提交来源，Darwin 未获取远端。');
  return finish('blocked', '当前 HEAD 不符，目标提交未能确认；请检查提交 ID 和本地 Git 对象。');
}

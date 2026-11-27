import { createHash, randomBytes } from 'node:crypto';
import { accessSync, chmodSync, constants, existsSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { delimiter, dirname, isAbsolute, join } from 'node:path';
import { TelegramChannel } from '../../src/channels/telegram.mjs';
import { channelOverview } from '../../src/channels/registry.mjs';
import { expandPath, sourceConfig } from '../../src/config.mjs';
import { safeError } from '../../src/diagnostics.mjs';
import { sourceCli } from '../../src/sources/cli.mjs';
import { WorkbenchError, requireValue } from './errors.mjs';

const FINISHED_STATES = new Set(['completed', 'failed', 'interrupted', 'cancelled']);

function hasConfigFile(configPath) {
  if (typeof configPath !== 'string' || !configPath) return false;
  try { return statSync(configPath).isFile(); } catch { return false; }
}

function writeAtomic(filePath, text) {
  const tmp = `${filePath}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
  writeFileSync(tmp, text, { mode: 0o600 });
  try {
    renameSync(tmp, filePath);
  } catch (err) {
    try { rmSync(tmp, { force: true }); } catch {}
    throw err;
  }
}

function updateConfigFile(configPath, mutate) {
  if (!hasConfigFile(configPath)) return null;
  const original = readFileSync(configPath, 'utf8');
  const raw = JSON.parse(original);
  mutate(raw);
  writeAtomic(configPath, `${JSON.stringify(raw, null, 2)}\n`);
  return () => writeAtomic(configPath, original);
}

function computeScope(db, config, projects) {
  const scope = createHash('sha256').update(JSON.stringify({
    appId: config.appId,
    owner: config.ownerOpenId,
    bot: config.botOpenId,
    groups: config.allowedGroupIds,
    projects,
    socket: config.socketPath
  })).digest('hex');
  const canonicalScope = createHash('sha256').update(JSON.stringify({ legacyScope: scope, targetSchema: 1 })).digest('hex');
  const workVersion = db.prepare("SELECT value FROM metadata WHERE key='workitem_schema'").get()?.value;
  if (workVersion) {
    return createHash('sha256').update(JSON.stringify({ targetScope: canonicalScope, workitemSchema: Number(workVersion) })).digest('hex');
  }
  const targetVersion = db.prepare("SELECT value FROM metadata WHERE key='target_schema'").get()?.value;
  return targetVersion ? canonicalScope : scope;
}

export function registerProject(workflow, input) {
  const id = input?.id;
  requireValue(typeof id === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(id), 'invalid_project', '项目 ID 须为 1–64 位字母、数字、下划线或横线。', 400);
  requireValue(!Object.hasOwn(workflow.config.projects ?? {}, id), 'project_exists', '项目 ID 已存在。', 409);
  requireValue(typeof input?.root === 'string' && input.root.trim(), 'invalid_project', '项目目录不能为空。', 400);
  const expanded = expandPath(input.root.trim());
  requireValue(isAbsolute(expanded), 'invalid_project', '项目目录须为绝对路径。', 400);
  let cwd;
  try { cwd = realpathSync(expanded); } catch { throw new WorkbenchError('invalid_project', '项目目录不存在或无法访问。', 400); }
  requireValue(statSync(cwd).isDirectory(), 'invalid_project', '项目路径必须是目录。', 400);

  const db = workflow.g.store.db;
  const nextProjects = { ...workflow.config.projects, [id]: cwd };
  const beforeScope = computeScope(db, workflow.config, workflow.config.projects);
  const afterScope = computeScope(db, workflow.config, nextProjects);

  const rollback = updateConfigFile(workflow.config.configPath, raw => {
    raw.projects = { ...(raw.projects ?? {}), [id]: cwd };
  });
  let changes;
  try {
    changes = db.prepare("UPDATE metadata SET value=? WHERE key='scope' AND value=?").run(afterScope, beforeScope).changes;
  } catch (err) {
    rollback?.();
    throw err;
  }
  if (changes !== 1) {
    rollback?.();
    throw new WorkbenchError('stale_action', '工作台项目范围已变化，请刷新后重试。');
  }

  workflow.config.projects = nextProjects;
  workflow.changed();
  return { project: workflow.projects().find(p => p.id === id), projects: workflow.projects() };
}

export function removeProject(workflow, input) {
  const id = input?.id;
  const projects = workflow.config.projects ?? {};
  requireValue(typeof id === 'string' && Object.hasOwn(projects, id), 'project_missing', '项目不存在。', 404);
  requireValue(Object.keys(projects).length > 1, 'last_project', '至少保留一个工程项目。', 409);
  requireValue(!workflow.db.all('delivery').some(d => d.project === id && !FINISHED_STATES.has(d.state)), 'project_busy', '该项目仍有活跃交付，无法移除。', 409);
  requireValue(!(workflow.config.sources ?? []).some(s => s.project === id), 'project_in_use', '请先移除关联该项目的需求来源。', 409);
  requireValue(!Object.values(workflow.config.evolution?.targets ?? {}).some(t => t?.project === id), 'project_in_use', '请先移除自迭代配置中关联该项目的目标。', 409);

  const db = workflow.g.store.db;
  const nextProjects = Object.fromEntries(Object.entries(projects).filter(([key]) => key !== id));
  const beforeScope = computeScope(db, workflow.config, projects);
  const afterScope = computeScope(db, workflow.config, nextProjects);

  const rollback = updateConfigFile(workflow.config.configPath, raw => {
    if (raw.projects && typeof raw.projects === 'object') delete raw.projects[id];
  });
  let changes;
  try {
    changes = db.prepare("UPDATE metadata SET value=? WHERE key='scope' AND value=?").run(afterScope, beforeScope).changes;
  } catch (err) {
    rollback?.();
    throw err;
  }
  if (changes !== 1) {
    rollback?.();
    throw new WorkbenchError('stale_action', '工作台项目范围已变化，请刷新后重试。');
  }

  workflow.config.projects = nextProjects;
  workflow.changed();
  return { removed: id, projects: workflow.projects() };
}

function findGhCli(env) {
  const dirs = [...String(env.PATH ?? '').split(delimiter).filter(Boolean), '/opt/homebrew/bin', '/usr/local/bin'];
  const seen = new Set();
  for (const dir of dirs) {
    if (!isAbsolute(dir) || seen.has(dir)) continue;
    seen.add(dir);
    try {
      const candidate = realpathSync(join(dir, 'gh'));
      accessSync(candidate, constants.X_OK);
      if (statSync(candidate).isFile()) return candidate;
    } catch {}
  }
  return null;
}

export async function probeGitHub(host = 'github.com', { cli = sourceCli, env = process.env } = {}) {
  requireValue(typeof host === 'string' && /^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/.test(host), 'invalid_host', 'GitHub 主机名无效。', 400);
  const cliPath = findGhCli(env);
  if (!cliPath) {
    return { available: false, cliPath: null, host, profile: '', account: '', repos: [], error: '本机未找到 gh CLI，请先安装并执行 gh auth login。' };
  }
  const cliEnv = Object.fromEntries(Object.entries({
    HOME: env.HOME,
    PATH: env.PATH,
    HTTPS_PROXY: env.HTTPS_PROXY,
    HTTP_PROXY: env.HTTP_PROXY,
    ALL_PROXY: env.ALL_PROXY,
    NO_PROXY: env.NO_PROXY,
    GH_HOST: host,
    GH_PROMPT_DISABLED: '1',
    GH_PAGER: 'cat'
  }).filter(([, value]) => value !== undefined));
  const opts = { env: cliEnv, timeoutMs: 8000, maxBytes: 262144, json: true };

  let viewer;
  try {
    const res = await cli(cliPath, ['api', '--hostname', host, 'graphql', '-f', 'query=query { viewer { id login } }'], opts);
    viewer = !res?.errors ? res?.data?.viewer : null;
  } catch (err) {
    return { available: false, cliPath, host, profile: '', account: '', repos: [], error: safeError(err) };
  }
  if (!viewer || typeof viewer.id !== 'string' || !viewer.id || typeof viewer.login !== 'string' || !viewer.login) {
    return { available: false, cliPath, host, profile: '', account: '', repos: [], error: 'GitHub 尚未登录或登录态无效，请先执行 gh auth login。' };
  }

  let repos = [];
  try {
    const rows = await cli(cliPath, ['api', '--hostname', host, 'user/repos?sort=pushed&per_page=30'], opts);
    if (Array.isArray(rows)) {
      repos = rows
        .filter(r => r && typeof (r.full_name ?? r.fullName) === 'string')
        .map(r => ({ fullName: r.full_name ?? r.fullName, private: !!r.private }));
    }
  } catch {}

  return { available: true, cliPath, host, profile: viewer.login, account: viewer.id, repos };
}

export function saveGitHubSource(workflow, input) {
  const host = (typeof input?.host === 'string' ? input.host.trim() : '') || 'github.com';
  const container = typeof input?.container === 'string' ? input.container.trim() : '';
  const rawId = typeof input?.id === 'string' ? input.id.trim() : '';
  const id = rawId || ('github-' + container.replace(/[^A-Za-z0-9_-]+/g, '-').toLowerCase()).slice(0, 64);
  const profile = typeof input?.profile === 'string' ? input.profile.trim() : undefined;
  const account = typeof input?.account === 'string' ? input.account.trim() : undefined;
  const cliPath = typeof input?.cliPath === 'string' ? input.cliPath.trim() : undefined;
  const candidate = {
    id,
    provider: 'github',
    host,
    container,
    project: input?.project,
    profile,
    account,
    cliPath,
    types: Array.isArray(input?.types) && input.types.length ? input.types : ['issue', 'pr'],
    agent: input?.agent || workflow.config.defaultAgent || 'codex',
    mode: input?.mode || 'write',
    manualOnly: input?.manualOnly ?? true,
    enabled: input?.enabled ?? true,
    initialSync: input?.initialSync || 'baseline',
    trustedActors: Array.isArray(input?.trustedActors) && input.trustedActors.length ? input.trustedActors : (account ? [account] : []),
    filters: { states: Array.isArray(input?.states) && input.states.length ? input.states : (Array.isArray(input?.filters?.states) && input.filters.states.length ? input.filters.states : ['open']) },
    pollIntervalSeconds: input?.pollIntervalSeconds ?? 3600,
    maxPages: input?.maxPages ?? 5,
    maxItems: input?.maxItems ?? 500
  };

  let validated;
  try {
    validated = sourceConfig(candidate, workflow.config.projects);
  } catch (err) {
    throw new WorkbenchError('invalid_source', err.message, 400);
  }

  const originalId = typeof input?.originalId === 'string' && input.originalId.trim() ? input.originalId.trim() : null;
  const sources = [...(workflow.config.sources ?? [])];
  if (originalId) {
    const index = sources.findIndex(s => s.id === originalId && s.provider === 'github');
    requireValue(index !== -1, 'source_missing', '原 GitHub 来源不存在。', 404);
    if (validated.id !== originalId) {
      requireValue(!sources.some(s => s.id === validated.id), 'source_conflict', '来源 ID 已被占用。', 409);
    }
    sources[index] = validated;
  } else {
    requireValue(!sources.some(s => s.id === validated.id), 'source_conflict', '来源 ID 已存在。', 409);
    sources.push(validated);
  }

  updateConfigFile(workflow.config.configPath, raw => {
    const list = Array.isArray(raw.sources) ? [...raw.sources] : [];
    if (originalId) {
      const idx = list.findIndex(s => s?.id === originalId);
      if (idx !== -1) list[idx] = validated;
      else list.push(validated);
    } else {
      list.push(validated);
    }
    raw.sources = list;
  });

  workflow.config.sources = sources;
  workflow.g.workitems?.configure([...(workflow.config.sources ?? []), ...workflow.db.all('connection').map(c => c.config)]);
  workflow.changed();
  return { source: validated, sources: workflow.githubCatalog.listSources() };
}

export function deleteGitHubSource(workflow, input) {
  const id = typeof input?.id === 'string' ? input.id.trim() : '';
  const sources = workflow.config.sources ?? [];
  requireValue(sources.some(s => s.id === id && s.provider === 'github'), 'source_missing', 'GitHub 来源不存在。', 404);

  const nextSources = sources.filter(s => s.id !== id);
  updateConfigFile(workflow.config.configPath, raw => {
    raw.sources = (Array.isArray(raw.sources) ? raw.sources : []).filter(s => s?.id !== id);
  });

  workflow.config.sources = nextSources;
  workflow.g.workitems?.configure([...(workflow.config.sources ?? []), ...workflow.db.all('connection').map(c => c.config)]);
  workflow.changed();
  return { deleted: id, sources: workflow.githubCatalog.listSources() };
}

function upsertEnvVar(envPath, key, value) {
  const line = `${key}=${value}`;
  let next;
  if (existsSync(envPath)) {
    const existing = readFileSync(envPath, 'utf8');
    const lines = existing.split(/\r?\n/);
    const idx = lines.findIndex(l => l.startsWith(`${key}=`));
    if (idx !== -1) {
      lines[idx] = line;
      next = lines.join('\n');
    } else {
      const trimmed = existing.replace(/\n+$/, '');
      next = trimmed ? `${trimmed}\n${line}\n` : `${line}\n`;
    }
  } else {
    next = `${line}\n`;
  }
  writeAtomic(envPath, next);
  chmodSync(envPath, 0o600);
}

const isChatId = value => (typeof value === 'string' && Boolean(value.trim())) || Number.isSafeInteger(value);

export async function saveChannelConfig(gateway, input, { env = process.env, createTelegram } = {}) {
  requireValue(input?.channel === 'telegram', 'invalid_channel', '仅支持配置 Telegram 渠道。', 400);
  requireValue(typeof input.enabled === 'boolean', 'invalid_channel', 'enabled 必须是布尔值。', 400);
  const accountId = input.accountId === undefined
    ? 'default'
    : (typeof input.accountId === 'string' && input.accountId.trim() ? input.accountId.trim() : null);
  requireValue(accountId, 'invalid_channel', 'accountId 必须是非空字符串。', 400);

  let ownerChatId;
  if (input.ownerChatId !== undefined && input.ownerChatId !== null && input.ownerChatId !== '') {
    requireValue(isChatId(input.ownerChatId), 'invalid_channel', 'ownerChatId 须为非空字符串或安全整数。', 400);
    ownerChatId = typeof input.ownerChatId === 'string' ? input.ownerChatId.trim() : input.ownerChatId;
  } else if (input.enabled) {
    throw new WorkbenchError('invalid_channel', '启用 Telegram 时必须填写 ownerChatId。', 400);
  }

  let allowedGroupIds = [];
  if (input.allowedGroupIds !== undefined) {
    requireValue(Array.isArray(input.allowedGroupIds) && input.allowedGroupIds.every(isChatId), 'invalid_channel', 'allowedGroupIds 须为群组 ID 数组。', 400);
    allowedGroupIds = input.allowedGroupIds.map(v => (typeof v === 'string' ? v.trim() : v));
  }

  let apiBase;
  if (input.apiBase !== undefined && input.apiBase !== null && input.apiBase !== '') {
    requireValue(typeof input.apiBase === 'string' && /^https?:\/\//i.test(input.apiBase.trim()) && URL.canParse(input.apiBase.trim()), 'invalid_channel', 'apiBase 必须是合法的 http(s) URL。', 400);
    apiBase = input.apiBase.trim();
  }

  let botToken = '';
  if (input.botToken !== undefined && input.botToken !== null && input.botToken !== '') {
    requireValue(typeof input.botToken === 'string' && !/[\r\n\0]/.test(input.botToken), 'invalid_channel', 'botToken 格式无效。', 400);
    botToken = input.botToken.trim();
  }

  const nextTelegram = {
    enabled: input.enabled,
    accountId,
    ...(ownerChatId !== undefined ? { ownerChatId } : {}),
    ...(allowedGroupIds.length ? { allowedGroupIds } : {}),
    ...(apiBase ? { apiBase } : {})
  };

  updateConfigFile(gateway.config.configPath, raw => {
    raw.channels = { ...(raw.channels ?? {}), telegram: nextTelegram };
  });

  if (botToken) {
    if (hasConfigFile(gateway.config.configPath)) {
      upsertEnvVar(join(dirname(gateway.config.configPath), '.env'), 'TELEGRAM_BOT_TOKEN', botToken);
    }
    env.TELEGRAM_BOT_TOKEN = botToken;
  }

  gateway.config.channels = { ...(gateway.config.channels ?? {}), telegram: nextTelegram };

  let startError;
  if (gateway.channels?.adapters) {
    for (const [key, adapter] of [...gateway.channels.adapters.entries()]) {
      if (adapter.channel !== 'telegram') continue;
      try {
        if (typeof adapter.stop === 'function') await adapter.stop();
        else if (typeof adapter.close === 'function') await adapter.close();
      } catch {}
      gateway.channels.adapters.delete(key);
    }
    if (nextTelegram.enabled && env.TELEGRAM_BOT_TOKEN) {
      const makeTelegram = createTelegram ?? (opts => new TelegramChannel(opts));
      const adapter = makeTelegram({ config: nextTelegram, token: env.TELEGRAM_BOT_TOKEN });
      gateway.channels.adapters.set(JSON.stringify([adapter.channel, adapter.accountId]), adapter);
      try {
        await adapter.start(d => gateway.receive(d), d => gateway.receiveCard(d));
      } catch (err) {
        startError = safeError(err, [env.TELEGRAM_BOT_TOKEN]);
      }
    }
  }

  return {
    channels: channelOverview(gateway.config, gateway.channels, env),
    ...(startError ? { warning: startError } : {})
  };
}

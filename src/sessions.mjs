import { keyOf } from './target.mjs';
import { AgentDiscovery } from './agents/discovery.mjs';
import { realpathSync } from 'node:fs';
import { backendOf } from './agents/identity.mjs';
import { isAllowedCwd } from './config.mjs';
import { chatOf, isPrivateTarget, sameChat, sameAccount } from './target.mjs';
import { extractFiles } from './artifacts.mjs';

export function boundedText(value, max, { empty = false, multiline = false } = {}) {
  if (typeof value !== 'string' || [...value].length > max || (multiline ? /[\p{Cf}\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/u : /[\p{Cc}\p{Cf}]/u).test(value)) throw new Error(`文字格式无效或超过 ${max} 字符。`);
  const text = value.trim();
  if (!empty && !text) throw new Error('请填写非空内容。');
  return text;
}

const fold = text => String(text ?? '').normalize('NFKC').toLocaleLowerCase();
const milliseconds = value => Number.isFinite(value) && value > 0 ? (value < 1e12 ? value * 1000 : value) : 0;

export class Sessions {
  constructor({ config, store, agents }) { Object.assign(this, { config, store, agents }); this.discovery = new AgentDiscovery({config,agents}); }
  async discover(scope,input) { if(scope.type!=='private')throw new Error('外部历史仅本人私聊或本机可查询。'); return this.discovery.discover(input,(backend,id)=>this.allowed(scope,backend==='codex'?id:backend+':'+id),keyOf(this.store.target(scope.target??scope.chatId,scope.type))); }
  filters(scope, input = {}) {
    const filters = { project: scope.type === 'group' ? this.store.group(scope.target ?? scope.chatId) : 'all', agent: 'all', query: '', favorite: 'all', archive: 'active', ...input };
    if (scope.type === 'group' && filters.project !== this.store.group(scope.target ?? scope.chatId)) throw new Error('只能管理本群项目。');
    if (filters.project !== 'all' && !Object.hasOwn(this.config.projects, filters.project)) throw new Error('未知项目。');
    if (!['all', ...this.agents.keys()].includes(filters.agent) || !['all', 'yes'].includes(filters.favorite) || !['active', 'archived', 'all'].includes(filters.archive)) throw new Error('无效的会话筛选条件。');
    filters.query = boundedText(filters.query, 200, { empty: true });
    return filters;
  }
  accountAllowed(target, id) {
    const route = this.store.route(id), meta = this.store.sessionMetadata(id);
    const evidence = [route,meta?.chat_id ? this.store.targetOf({chat_id:meta.chat_id}) : null,
      ...this.store.runRecords().filter(row => row.sessionId === id).map(row => row.target)].filter(Boolean);
    // No durable ownership evidence retains the original unowned-CLI behavior.
    // Conflicting or foreign ownership is never guessed away by an absent route.
    return evidence.every(identity => sameAccount(identity,this.store.target(target)));
  }
  allowed(scope, id) {
    if (this.store.workflowSession(id) || this.store.workSession(id) || this.store.collaborationMember(id) || this.store.threadMode(id) === 'inspect') return false;
    if (!this.accountAllowed(this.store.target(scope.target ?? scope.chatId,scope.type),id)) return false;
    if (scope.type === 'private') return true;
    const meta = this.store.sessionMetadata(id), route = this.store.route(id);
    return meta?.scope_type === 'group' && meta.chat_id === this.store.chatKey(scope.target ?? scope.chatId,scope.type) &&
      (!route || (!isPrivateTarget(route) && sameChat(route,this.store.target(scope.target ?? scope.chatId,'group'))));
  }
  project(thread) {
    if (!thread || !isAllowedCwd(this.config, thread.cwd)) throw new Error('会话不属于允许的项目。');
    return Object.entries(this.config.projects).find(([, cwd]) => cwd === realpathSync(thread.cwd))[0];
  }
  entry(scope, thread) {
    if (!this.allowed(scope, thread.id)) throw new Error('会话已不在本入口的管理范围，请刷新。');
    const project = scope.type === 'group' ? this.store.group(scope.target ?? scope.chatId) : this.project(thread);
    if (scope.type === 'group' && this.config.projects[project] !== realpathSync(thread.cwd)) throw new Error('会话不属于本群项目。');
    if (scope.type === 'group' && project !== this.store.group(scope.target ?? scope.chatId)) throw new Error('会话不属于本群项目。');
    const meta = this.store.sessionMetadata(thread.id) ?? { title: '', favorite: 0, archived: 0, revision: 0, binding_revision: 0 };
    const runs = this.store.runRecords().filter(row => row.sessionId === thread.id);
    const updatedAt = Math.max(milliseconds(thread.updatedAt), ...runs.map(row => row.endedAt ?? row.startedAt), 0);
    const nativeTitle = thread.nativeTitle ?? thread.name ?? extractFiles(thread.preview ?? '').text.slice(0, 80);
    const latest = backendOf(thread.id) === 'codex'
      ? thread.turns?.flatMap(turn => turn.items ?? []).findLast(item => item.type === 'agentMessage')?.text
      : thread.preview;
    const preview = latest ? extractFiles(latest).text : '';
    return { ...thread, nativeTitle, preview, project, backend: backendOf(thread.id), meta, title: meta.title || nativeTitle || '未命名会话', updatedAt,
      route: this.store.route(thread.id), mode: this.store.threadMode(thread.id) };
  }
  async get(scope, id, includeItems = true) {
    if (typeof id !== 'string' || !this.allowed(scope, id)) throw new Error('会话不在本入口的管理范围。');
    const wake = this.store.readWake(id), route = this.store.route(id);
    if (wake && route && !isPrivateTarget(route)) return this.entry(scope, { id, cwd: this.config.projects[this.store.group(route)],
      status: { type: wake === 1 ? 'notLoaded' : 'unknown' }, preview: wake === 1 ? '空白话题已休眠，在原话题发问后创建新的只读会话。' : '空白话题创建结果未确认，请查询处理。' });
    const agent = this.agents.get(backendOf(id));
    if (!agent?.available) throw new Error('此 Agent 不可用。');
    const thread = await agent.read(id, true, includeItems || agent.id === 'codex');
    if (thread.id !== id) throw new Error('后端返回的会话身份不匹配。');
    return this.entry(scope, thread);
  }
  async list(scope, input = {}) {
    const filters = this.filters(scope, input), rows = new Map(), errors = [];
    const add = thread => {
      if (this.store.workflowSession(thread.id) || this.store.workSession(thread.id) || this.store.collaborationMember(thread.id) || this.store.threadMode(thread.id) === 'inspect') return;
      const row = this.entry(scope, thread);
      if (filters.project !== 'all' && filters.project !== row.project) return;
      if (filters.agent !== 'all' && filters.agent !== row.backend) return;
      rows.set(row.id, row);
    };
    if (scope.type === 'group') {
      for (const meta of this.store.sessionMetadataRows().filter(row => row.scope_type === 'group' && row.chat_id === this.store.chatKey(scope.target ?? scope.chatId,scope.type) && this.allowed(scope, row.session_id))) {
        if (filters.agent !== 'all' && filters.agent !== backendOf(meta.session_id)) continue;
        try { add(await this.get(scope, meta.session_id, false)); }
        catch { errors.push(`${backendOf(meta.session_id)} · ${meta.session_id}：暂不可查询`); }
      }
    } else {
      const projects = Object.entries(this.config.projects).filter(([name]) => filters.project === 'all' || filters.project === name);
      for (const [backend, agent] of this.agents) {
        if (filters.agent !== 'all' && filters.agent !== backend) continue;
        if (!agent.available) { errors.push(`${agent.label ?? backend}：不可用，未查询其历史`); continue; }
        for (const [project, cwd] of projects) {
          try {
            let cursor;
            const seen = new Set();
            do {
              const result = await agent.list(cwd, cursor);
              if (!Array.isArray(result.data)) throw new Error('无效历史列表。');
              for (const thread of result.data) {
                if (typeof thread.id !== 'string') throw new Error('历史会话身份无效。');
                if (!this.allowed(scope,thread.id)) continue;
                if (backendOf(thread.id) !== backend || this.project(thread) !== project) throw new Error('历史身份或项目不匹配。');
                if (backend === 'codex') {
                  try {
                    const detail = await agent.read(thread.id, true, true);
                    if (detail.id !== thread.id) throw new Error('会话身份不匹配。');
                    add({ ...thread, ...detail });
                  } catch {
                    add({ ...thread, turns: [], summaryUnknown: true });
                    errors.push(`Codex · ${thread.id}：最近回复未查询，请刷新或检查后端`);
                  }
                } else add(thread);
              }
              cursor = result.nextCursor;
              if (cursor && seen.has(cursor)) throw new Error('历史分页未前进。');
              seen.add(cursor);
            } while (cursor);
          } catch { errors.push(`${agent.label ?? backend} · ${project}：历史未完整查询，请刷新或检查后端`); }
        }
      }
      for (const row of this.store.bindings()) if (row.thread_id && this.allowed(scope,row.thread_id) && !rows.has(row.thread_id) && (filters.agent === 'all' || backendOf(row.thread_id) === filters.agent)) {
        try { add(await this.get(scope, row.thread_id, false)); }
        catch { errors.push(`${backendOf(row.thread_id)} · ${row.thread_id}：绑定暂不可查询`); }
      }
    }
    const query = fold(filters.query);
    return { filters, errors, rows: [...rows.values()].filter(row =>
      (filters.favorite !== 'yes' || row.meta.favorite) &&
      (filters.archive === 'all' || !!row.meta.archived === (filters.archive === 'archived')) &&
      (!query || [row.meta.title, row.nativeTitle, row.preview].some(text => fold(text).includes(query))))
      .sort((a, b) => b.updatedAt - a.updatedAt || a.id.localeCompare(b.id)) };
  }
  async organize(scope, id, revision, patch) {
    await this.get(scope, id, false);
    if (patch.title !== undefined) patch = { ...patch, title: boundedText(patch.title, 120, { empty: true }) };
    this.store.ensureSessionMetadata(id);
    return this.store.updateSessionMetadata(id, revision, patch);
  }
  location(row) {
    if (!row.route) return '未绑定，可选择继续';
    return isPrivateTarget(row.route) ? '本人私聊' : `群话题 ${chatOf(row.route)} / ${row.route.topicId}`;
  }
}

import { createHash } from 'node:crypto';
import { accessSync, constants, realpathSync } from 'node:fs';
import { delimiter, isAbsolute, join } from 'node:path';
import { MeegleSource } from '../../src/sources/meegle.mjs';
import { readRequirementContext } from '../../src/sources/meegle-context.mjs';
import { WorkbenchError, requireValue } from '../god-core/errors.mjs';
import { LarkDocuments, materialDigest } from './lark-documents.mjs';

const positiveId = /^[1-9]\d*$/;
const scopeKey = /^[\w-]+$/;
const terminalState = /^(已完成|已结束|已关闭|已终止|已修复|已解决|完成|结束|关闭|终止|修复|解决|done|closed|completed|finished|resolved|cancelled|canceled)$/i;
const CLOSED_RE = /^(closed|已关闭)$/i;
const RESOLVED_RE = /^(resolved|done|completed|已修复|已解决|已完成)$/i;
const pageSize = 50;
const maxBugs = 200;

function quoteIdentifier(value) {
  requireValue(typeof value === 'string' && value.length > 0 && !/[`\u0000-\u001f]/.test(value), 'invalid_field', 'Meegle 查询字段无效。', 400);
  return '`' + value + '`';
}

export function bugContentDigest({ title, description, descriptions = [] }) {
  return createHash('sha256').update(JSON.stringify({
    title, description, descriptions: (descriptions ?? []).map(({ name, value }) => ({ name, value })),
  })).digest('hex');
}

export class MeegleBugMonitor {
  constructor({ meegle, larkDocuments, cli, env = process.env } = {}) {
    this.meegle = meegle ?? new MeegleSource({ cli, env });
    this.larkDocuments = larkDocuments ?? new LarkDocuments({ env, cli });
    this.env = env;
    this.injectedMeegle = meegle != null;
  }

  close() {
    this.meegle.close?.();
  }

  async #scope({ profile = 'default', space, bugType, host, account, cliPath, maxPages = 10 }) {
    requireValue(typeof space === 'string' && scopeKey.test(space) && typeof bugType === 'string' && scopeKey.test(bugType), 'invalid_scope', 'Meegle 空间或缺陷类型无效。', 400);
    requireValue(typeof profile === 'string' && /^[\w.-]{1,80}$/.test(profile), 'invalid_profile', 'Meegle 登录配置名称无效。', 400);
    requireValue(Number.isSafeInteger(maxPages) && maxPages > 0, 'invalid_query', 'Meegle 分页上限无效。', 400);
    if (!cliPath) {
      for (const dir of (this.env.PATH ?? '').split(delimiter).filter(isAbsolute)) {
        try {
          const path = realpathSync(join(dir, 'meegle'));
          accessSync(path, constants.X_OK);
          cliPath = path;
          break;
        } catch {}
      }
      if (!cliPath && !this.injectedMeegle) throw new WorkbenchError('meegle_missing', '本机尚未安装 Meegle CLI。', 503);
    }
    const scope = { profile, container: space, types: [bugType], host: host ?? 'project.feishu.cn', account, cliPath, maxPages };
    if (host == null || account == null) {
      const status = await this.meegle.command(scope, ['auth', 'status']);
      requireValue(status?.authenticated === true && typeof status.host === 'string', 'auth_required', '请先完成本机 Meegle 登录。', 401);
      const currentHost = status.host.toLowerCase().replace(/\.$/, '');
      requireValue(host == null || host.toLowerCase().replace(/\.$/, '') === currentHost, 'identity_changed', 'Meegle 登录站点已变化。');
      scope.host = currentHost;
      const user = await this.meegle.command(scope, ['user', 'me']);
      requireValue(typeof user?.user_key === 'string' && user.user_key.trim(), 'identity_unverified', '未取得 Meegle 登录账号。');
      requireValue(account == null || account === user.user_key, 'identity_changed', 'Meegle 登录账号已变化。');
      scope.account = user.user_key;
    }
    return scope;
  }

  async #context(scope, id, type, signal) {
    signal?.throwIfAborted();
    const raw = await this.meegle.detail(scope, id, type);
    signal?.throwIfAborted();
    const item = raw.work_item_attribute;
    const fact = {
      title: item.work_item_name,
      state: item.work_item_status.key,
      body: raw.work_item_fields?.find(field => field.key === 'description')?.value ?? '',
    };
    return { raw, fact, context: await readRequirementContext(this.meegle, scope, id, type, fact, { contentOnly: true }) };
  }

  async poll(watch, { signal } = {}) {
    signal?.throwIfAborted();
    const {
      space, bugType, states = [], excludeCompleted = true, relatedToMe = true,
      relatedStoryIds = [], relationField = '', query = '', recentDays = null,
    } = watch.meegle;
    requireValue(Array.isArray(states) && states.every(state => typeof state === 'string' && /^[\w.-]+$/.test(state)), 'invalid_states', 'Meegle 缺陷状态无效。', 400);
    requireValue(Array.isArray(relatedStoryIds) && relatedStoryIds.every(id => typeof id === 'string' && positiveId.test(id)), 'invalid_story_ids', 'Meegle 关联需求 ID 无效。', 400);
    requireValue(typeof query === 'string' && query.length <= 200, 'invalid_query', 'Meegle 搜索词无效。', 400);
    requireValue(recentDays == null || (Number.isInteger(recentDays) && recentDays >= 1 && recentDays <= 365), 'invalid_query', 'Meegle 最近天数须为 1–365 的整数。', 400);
    const scope = await this.#scope(watch.meegle);
    signal?.throwIfAborted();
    const params = { project_key: space, work_item_type: bugType };
    const fields = excludeCompleted || relatedToMe || recentDays != null || (relatedStoryIds.length && !relationField)
      ? await this.meegle.paged(scope, 'workitem', 'meta-fields', params, 'list') : [];
    const conditions = [];

    if (relatedToMe) {
      requireValue(scopeKey.test(scope.account ?? ''), 'identity_unverified', 'Meegle 登录账号无效。');
      const roles = await this.meegle.paged(scope, 'workitem', 'meta-roles', params, 'list');
      const member = `'<id:${scope.account}>'`;
      const personal = fields.filter(f => ['user', 'multi-user'].includes(f.field_type) && /负责人|处理人|责任人|^owner$/i.test(f.field_name)).map(f => {
        const column = quoteIdentifier(f.field_key);
        return f.field_type === 'multi-user' ? `array_contains(${column}, ${member})` : `${column} = ${member}`;
      });
      for (const role of roles) {
        requireValue(typeof role.role_name === 'string' && role.role_name && typeof role.role_id === 'string' && role.role_id, 'person_metadata', 'Meegle 角色元数据无效。', 502);
        const collision = fields.some(f => f.field_name === role.role_name) || roles.filter(r => r.role_name === role.role_name).length > 1;
        const column = collision ? `__role_${space}_${bugType}_${role.role_id}` : `__${role.role_name}`;
        personal.push(`array_contains(${quoteIdentifier(column)}, ${member})`);
      }
      requireValue(personal.length, 'person_metadata', 'Meegle 未提供可筛选本人的字段或角色。', 502);
      conditions.push(`(${personal.join(' OR ')})`);
    }
    if (excludeCompleted) {
      const options = fields.find(f => f.field_type === '_work_item_status')?.option;
      requireValue(Array.isArray(options) && options.length > 0, 'state_metadata', 'Meegle 未提供缺陷状态选项。', 502);
      const excluded = options.filter(o => terminalState.test(o.option_name ?? o.label ?? '')).map(o => o.option_id);
      requireValue(excluded.every(id => typeof id === 'string' && id.length > 0 && !/[\u0000-\u001f<>]/.test(id)), 'state_metadata', 'Meegle 缺陷状态标识无效。', 502);
      if (excluded.length) conditions.push('`work_item_status` NOT IN (' + excluded.map(id => `'<id:${id.replaceAll('\\', '\\\\').replaceAll("'", "''")}>'`).join(', ') + ')');
    }
    if (states.length) conditions.push('`work_item_status` IN (' + states.map(id => `'<id:${id}>'`).join(', ') + ')');
    const linkedStoryField = relationField
      || fields.find(f => f.field_key === '_field_linked_story' || /关联.*需求|所属需求/i.test(f.field_name))?.field_key
      || fields.find(f => /work_?item_related|relation/i.test(f.field_type) && /需求|story/i.test(`${f.field_key} ${f.field_name}`))?.field_key
      || fields.find(f => /work_?item_related|relation/i.test(f.field_type))?.field_key
      || '';
    if (relatedStoryIds.length) {
      const relation = linkedStoryField ? quoteIdentifier(linkedStoryField) : "relation_field_chain('__父工作项')";
      conditions.push(`any_relation_match(${relation}, x -> x.\`work_item_id<target:all>\` IN (${relatedStoryIds.map(id => `'${id}'`).join(', ')}))`);
    }
    if (recentDays != null) {
      const dateFields = fields.filter(f => f.field_type === 'date' && /^(start_time|created_at|updated_at)$/i.test(f.field_key));
      const matched = dateFields.length ? dateFields : fields.filter(f => f.field_type === 'date' && /提出时间|创建时间|更新时间/i.test(f.field_name));
      requireValue(matched.length > 0, 'time_metadata', 'Meegle 未提供可用于按天数筛选的时间字段。', 502);
      conditions.push(`(${matched.map(f => `RELATIVE_DATETIME_BETWEEN(${quoteIdentifier(f.field_key)}, 'past', '${recentDays}d')`).join(' OR ')})`);
    }
    if (query) {
      const term = query.replaceAll('\\', '\\\\').replaceAll("'", "''").replaceAll('%', '\\%').replaceAll('_', '\\_');
      conditions.push(/^\d+$/.test(query) ? `\`work_item_id\` = ${query}` : `\`name\` LIKE '%${term}%'`);
    }

    signal?.throwIfAborted();
    const where = conditions.length ? ` WHERE ${conditions.join(' AND ')}` : '';
    const selectCols = ['`work_item_id`', '`name`', '`work_item_status`', ...(!relatedStoryIds.length && linkedStoryField ? [quoteIdentifier(linkedStoryField)] : [])];
    const mql = `SELECT ${selectCols.join(', ')} FROM \`${space}\`.\`${bugType}\`${where} ORDER BY \`work_item_id\` DESC`;
    let result = await this.meegle.business(scope, 'workitem', 'query', { project_key: space, mql });
    const ids = new Set();
    const discoveredStoryIds = new Set();
    if (!(result?.list === null && result.data && Object.keys(result.data).length === 0)) {
      const summary = result?.list?.[0];
      requireValue(result?.list?.length === 1 && summary?.group_infos?.length === 1 && Number.isSafeInteger(summary.count) && summary.count >= 0, 'source_invalid', 'Meegle 缺陷查询响应无效。', 502);
      const group = summary.group_infos[0].group_id;
      const session = result.session_id;
      const pages = Math.min(scope.maxPages, Math.ceil(Math.min(summary.count, maxBugs) / pageSize));
      for (let page = 1; page <= pages; page++) {
        signal?.throwIfAborted();
        if (page > 1) {
          requireValue(typeof session === 'string' && session, 'source_invalid', 'Meegle 缺陷分页会话无效。', 502);
          result = await this.meegle.business(scope, 'workitem', 'query', { project_key: space, session_id: session, group_pagination_list: [{ group_id: group, page_num: page }] });
        }
        const rows = result.data?.[group];
        requireValue(Array.isArray(rows) && rows.length === Math.min(pageSize, summary.count - ids.size), 'source_invalid', 'Meegle 缺陷分页不完整。', 502);
        for (const row of rows) {
          const value = row.moql_field_list?.find(field => field.key === 'work_item_id')?.value?.long_value;
          const id = String(value);
          requireValue((typeof value === 'string' || Number.isSafeInteger(value)) && positiveId.test(id) && !ids.has(id), 'source_invalid', 'Meegle 缺陷 ID 无效或重复。', 502);
          ids.add(id);
          if (linkedStoryField) {
            const rel = row.moql_field_list?.find(field => field.key === linkedStoryField)?.value;
            const relKeys = [rel?.key_label_value?.key, ...(rel?.key_label_value_list ?? []).map(item => item?.key)].filter(k => typeof k === 'string' && positiveId.test(k));
            for (const key of relKeys) discoveredStoryIds.add(key);
          }
        }
      }
    }

    const bugs = [];
    for (const id of ids) {
      const { raw, fact, context } = await this.#context(scope, id, bugType, signal);
      signal?.throwIfAborted();
      const bug = {
        id, type: bugType, title: fact.title, status: fact.state, description: fact.body,
        descriptions: context.descriptions.map(({ key, name, text }) => ({ key, name, value: text })),
        documents: context.documents, url: await this.meegle.requirementLink(scope, id, bugType),
      };
      bugs.push({ ...bug, contentDigest: bugContentDigest(bug), raw });
    }
    const storyContexts = [];
    const targetStoryIds = relatedStoryIds.length ? [...new Set(relatedStoryIds)] : [...discoveredStoryIds].slice(0, 6);
    if (targetStoryIds.length) {
      signal?.throwIfAborted();
      let storyType = watch.meegle.storyType;
      if (storyType == null) {
        const { list } = await this.meegle.business(scope, 'workitem', 'meta-types', { project_key: space });
        storyType = list.find(type => /^(主需求|需求|用户故事|story|requirement)$/i.test(type.name))?.type_key ?? 'story';
      }
      const storyScope = { ...scope, types: [storyType] };
      for (const id of targetStoryIds) storyContexts.push((await this.#context(storyScope, id, storyType, signal)).context);
    }
    const { referenceDocs, materialDigest } = await this.loadReferenceDocs(watch, storyContexts, { signal });
    const { profile, host, account } = scope;
    return { bugs, referenceDocs, materialDigest, identity: { profile, host, account } };
  }

  async loadReferenceDocs(watch, storyContexts = [], { signal } = {}) {
    signal?.throwIfAborted();
    const documents = storyContexts.flatMap(context => context.documents);
    if (watch.referenceDocUrls?.length) documents.push({ name: '参考文档', links: watch.referenceDocUrls });
    if (!documents.length) return { referenceDocs: [], materialDigest: materialDigest([]) };
    const referenceDocs = await this.larkDocuments.read({ documents }, { signal });
    signal?.throwIfAborted();
    return { referenceDocs, materialDigest: materialDigest(referenceDocs) };
  }

  async previewWriteback(watch, workItemId, { comment, targetState } = {}) {
    requireValue((typeof workItemId === 'string' || Number.isSafeInteger(workItemId)) && positiveId.test(workItemId), 'invalid_work_item_id', 'Meegle 缺陷 ID 无效。', 400);
    const preview = { workItemId, comment, targetState, availableTransitions: [] };
    if (targetState) {
      const scope = await this.#scope(watch.meegle);
      const response = await this.meegle.business(scope, 'workflow', 'list-state-transitions', {
        project_key: scope.container, work_item_id: String(workItemId), work_item_type: scope.types[0], user_key: scope.account,
      });
      requireValue(Array.isArray(response?.transition), 'source_invalid', 'Meegle 状态流转响应无效。', 502);
      preview.availableTransitions = response.transition;
      const matches = response.transition.filter(t => t.state_key === targetState || t.state_name === targetState);
      if (matches.length === 1) {
        const { id } = matches[0];
        requireValue((typeof id === 'string' || Number.isSafeInteger(id)) && positiveId.test(id), 'source_invalid', 'Meegle 状态流转标识无效。', 502);
        preview.transitionId = String(id);
      }
    }
    return preview;
  }

  async executeWriteback(watch, workItemId, { workItemId: confirmedId, comment, targetState, transitionId }) {
    requireValue((typeof workItemId === 'string' || Number.isSafeInteger(workItemId)) && positiveId.test(workItemId), 'invalid_work_item_id', 'Meegle 缺陷 ID 无效。', 400);
    requireValue(confirmedId == null || String(confirmedId) === String(workItemId), 'invalid_work_item_id', 'Meegle 缺陷 ID 与确认目标不一致。', 400);
    requireValue(comment == null || typeof comment === 'string', 'invalid_comment', 'Meegle 评论无效。', 400);
    requireValue(!targetState || transitionId != null, 'transition_unavailable', 'Meegle 目标状态没有已确认的流转。');
    requireValue(transitionId == null || ((typeof transitionId === 'string' || Number.isSafeInteger(transitionId)) && positiveId.test(transitionId)), 'invalid_transition', 'Meegle 状态流转标识无效。', 400);
    const result = {};
    if (!comment && transitionId == null) return result;
    const scope = await this.#scope(watch.meegle);
    await this.meegle.authenticate(scope);
    const params = { project_key: scope.container, work_item_id: String(workItemId) };
    if (comment) {
      result.comment = await this.meegle.command(scope, ['comment', 'add'], { ...params, action: 'create', content: comment });
      requireValue(result.comment?.action === 'create' && result.comment.success === true, 'write_response', 'Meegle 未确认评论写入成功。', 502);
    }
    if (transitionId != null) result.transition = await this.meegle.command(scope, ['workflow', 'transition-state'], { ...params, transition_id: String(transitionId) });
    return result;
  }

  async closeResolvedBug(watch, workItemId, { comment, targetState } = {}) {
    requireValue((typeof workItemId === 'string' || Number.isSafeInteger(workItemId)) && positiveId.test(workItemId), 'invalid_work_item_id', 'Meegle 缺陷 ID 无效。', 400);
    requireValue(comment == null || typeof comment === 'string', 'invalid_comment', 'Meegle 评论无效。', 400);
    requireValue(targetState == null || typeof targetState === 'string', 'invalid_target_state', 'Meegle 目标状态无效。', 400);
    const scope = await this.#scope(watch.meegle);
    await this.meegle.authenticate(scope);
    const params = { project_key: scope.container, work_item_id: String(workItemId) };
    const workflowParams = { ...params, work_item_type: scope.types[0] };
    if (comment) {
      const result = await this.meegle.command(scope, ['comment', 'add'], { ...params, action: 'create', content: comment });
      requireValue(result?.action === 'create' && result.success === true, 'write_response', 'Meegle 未确认评论写入成功。', 502);
    }

    const steps = [];
    const matchesTarget = t => t.state_key === targetState || t.state_name === targetState;
    const matchesState = (t, re) => re.test(t.state_key) || re.test(t.state_name);
    for (let step = 0; step < 2; step++) {
      const response = await this.meegle.command(scope, ['workflow', 'list-state-transitions'], {
        ...workflowParams, user_key: scope.account,
      });
      requireValue(Array.isArray(response?.transition), 'source_invalid', 'Meegle 状态流转响应无效。', 502);
      const { transition } = response;
      const next = (targetState == null ? transition.find(t => matchesState(t, CLOSED_RE)) : transition.find(matchesTarget))
        ?? (step === 0 && (targetState == null || CLOSED_RE.test(targetState)) ? transition.find(t => matchesState(t, RESOLVED_RE)) : undefined);
      if (!next) {
        if (step === 0) throw new WorkbenchError('transition_unavailable', 'Meegle 缺陷没有可用的关闭或解决流转状态。');
        break;
      }

      const { id, state_key: stateKey, state_name: stateName } = next;
      requireValue((typeof id === 'string' || Number.isSafeInteger(id)) && positiveId.test(id) && typeof stateKey === 'string' && stateKey,
        'source_invalid', 'Meegle 状态流转标识无效。', 502);
      const required = await this.meegle.command(scope, ['workflow', 'list-state-required'], { ...workflowParams, state_key: stateKey });
      requireValue(required && typeof required === 'object' && (required.form_items == null || Array.isArray(required.form_items)),
        'source_invalid', 'Meegle 流转必填项响应无效。', 502);
      const missing = (required.form_items ?? []).filter(item => item.finished === false)
        .map(item => item.name || item.field_name || item.key || item.field_key);
      if (missing.length) throw new WorkbenchError('missing_required_fields', `Meegle 流转到 ${stateName || stateKey} 缺少必填字段：${missing.join(', ')}`);
      await this.meegle.command(scope, ['workflow', 'transition-state'], { ...params, transition_id: String(id) });
      steps.push({ transitionId: String(id), stateKey, stateName });
      if (targetState == null ? matchesState(next, CLOSED_RE) : matchesTarget(next)) break;
    }
    return { workItemId: String(workItemId), commentAdded: Boolean(comment), steps,
      finalState: steps.at(-1)?.stateKey ?? null, finalStateName: steps.at(-1)?.stateName ?? null };
  }
}

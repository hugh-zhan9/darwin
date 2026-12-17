import React, {useEffect, useMemo, useRef, useState} from 'react';
import {api, peekCache} from './api.mjs';
import {AgentAvailabilityWarning, AgentSelect} from './agent-select.jsx';
import {Dialog, Markdown} from './components.jsx';

const DEFAULT_AGENTS = ['codex', 'claude', 'pi', 'agy'];

const RUN_STATE_META = {
  queued: {label: '排队中', tone: 'neutral'},
  context_loading: {label: '拉取上下文', tone: ''},
  analyzing: {label: '根因分析', tone: ''},
  fixing: {label: '修复中', tone: ''},
  deploying: {label: '部署中', tone: ''},
  verifying: {label: 'E2E 验证', tone: ''},
  merging: {label: '合并推送', tone: ''},
  knowledge_sync: {label: '同步知识库', tone: ''},
  closing: {label: '关闭缺陷', tone: ''},
  completed: {label: '已完成', tone: 'success'},
  blocked: {label: '已阻塞', tone: 'attention'},
  unknown: {label: '待核实', tone: 'attention'},
  cancelled: {label: '已取消', tone: 'neutral'}
};

const PIPELINE_STAGES = [
  {key: 'context_loading', label: '拉取上下文'},
  {key: 'analyzing', label: '根因分析'},
  {key: 'fixing', label: '修复中'},
  {key: 'deploying', label: '部署中'},
  {key: 'verifying', label: 'E2E 验证'},
  {key: 'merging', label: '合并推送'},
  {key: 'knowledge_sync', label: '同步知识库'},
  {key: 'completed', label: '已完成'}
];

const DEPLOY_STATE_LABELS = {
  deployed: '已部署',
  succeeded: '已部署',
  success: '已部署',
  ok: '已部署',
  failed: '失败',
  approval_required: '待审批',
  unknown: '待核实'
};

const WRITEBACK_STATE_LABELS = {
  completed: '已回写',
  delivered: '已回写',
  confirmed: '已回写',
  submitting: '提交中',
  unknown: '待核实',
  failed: '回写失败'
};

const TERMINAL_STATES = new Set(['completed', 'blocked', 'unknown', 'cancelled']);
const PROTECTED_BRANCHES = new Set(['main', 'master', 'prod', 'production']);

function formatDateTime(value) {
  if (!value) return '—';
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? String(value) : date.toLocaleString('zh-CN');
}

function formatBytes(bytes) {
  if (typeof bytes !== 'number' || Number.isNaN(bytes)) return '';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function safeHttpUrl(value) {
  if (typeof value !== 'string' || !value.trim()) return null;
  try {
    const parsed = new URL(value.trim());
    return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? parsed.href : null;
  } catch {
    return null;
  }
}

function splitListInput(text) {
  return String(text ?? '')
    .split(/[\n,，]+/)
    .map(item => item.trim())
    .filter(Boolean);
}

function splitLinesInput(text) {
  return String(text ?? '')
    .split(/\r?\n/)
    .map(item => item.trim())
    .filter(Boolean);
}

function parseCommandInput(text) {
  const trimmed = String(text ?? '').trim();
  if (!trimmed) return [];
  if (trimmed.startsWith('[')) {
    try {
      const parsed = JSON.parse(trimmed);
      if (Array.isArray(parsed)) {
        return parsed.map(item => String(item ?? '').trim()).filter(Boolean);
      }
    } catch {
      // Fallback to shell-like tokenization when not valid JSON.
    }
  }
  const tokens = [];
  let current = '';
  let quote = null;
  let escaped = false;
  for (const ch of trimmed) {
    if (escaped) {
      current += ch;
      escaped = false;
      continue;
    }
    if (ch === '\\' && quote !== "'") {
      escaped = true;
      continue;
    }
    if (quote) {
      if (ch === quote) {
        quote = null;
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (/\s/.test(ch)) {
      if (current) {
        tokens.push(current);
        current = '';
      }
      continue;
    }
    current += ch;
  }
  if (current) tokens.push(current);
  return tokens;
}

function formatCommandInput(command) {
  if (!Array.isArray(command) || command.length === 0) return '';
  return command
    .map(part => {
      const s = String(part ?? '');
      return /[\s"']/.test(s) ? JSON.stringify(s) : s;
    })
    .join(' ');
}

function renderTextValue(value) {
  if (value == null || value === '') return '—';
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
    return String(value);
  }
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

function getRunStateMeta(state) {
  return RUN_STATE_META[state] ?? {label: state || '未知', tone: 'neutral'};
}

function isRunActive(state) {
  return Boolean(state) && !TERMINAL_STATES.has(state);
}

function normalizeAgentChoices(agents) {
  const source = Array.isArray(agents) && agents.length > 0 ? agents : DEFAULT_AGENTS;
  return source.map(item => (typeof item === 'string' ? {id: item, label: item} : item));
}

function emptyDeployedTarget() {
  return {repoPath: '', job: '', runnerId: '', targetName: '', endpoint: ''};
}

function createInitialWatchForm(watch, projects, agents) {
  const agentChoices = normalizeAgentChoices(agents);
  const defaultAgent = agentChoices[0]?.id ?? 'codex';
  const defaultProject = projects?.[0] ?? '';
  const meegle = watch?.meegle ?? {};
  const git = watch?.git ?? {};
  const e2e = watch?.e2e ?? {};
  const local = e2e.local ?? {};
  const deployed = e2e.deployed ?? {};
  const acceptance = deployed.acceptance ?? {};
  const knowledge = watch?.knowledge ?? {};
  const writeback = watch?.writeback ?? {};

  return {
    name: watch?.name ?? '',
    enabled: watch ? Boolean(watch.enabled) : true,
    projectId: watch?.projectId ?? defaultProject,
    repositories: Array.isArray(watch?.repositories) ? watch.repositories.join('\n') : '',
    agent: watch?.agent ?? defaultAgent,
    maxConcurrentRuns: String(watch?.maxConcurrentRuns ?? 2),
    notifyFeishu: watch ? Boolean(watch.notifyFeishu) : true,

    meegleProfile: meegle.profile ?? 'default',
    meegleSpace: meegle.space ?? '',
    meegleBugType: meegle.bugType ?? '',
    meegleStoryType: meegle.storyType ?? '',
    meegleStates: Array.isArray(meegle.states) ? meegle.states.join(', ') : '',
    meegleExcludeCompleted: meegle.excludeCompleted ?? true,
    meegleRelatedToMe: meegle.relatedToMe ?? true,
    meegleRelatedStoryIds: Array.isArray(meegle.relatedStoryIds) ? meegle.relatedStoryIds.join(', ') : '',
    meegleRelationField: meegle.relationField ?? '',
    meegleQuery: meegle.query ?? '',
    meegleRecentDays: meegle.recentDays != null ? String(meegle.recentDays) : '',
    meeglePollIntervalSeconds: String(meegle.pollIntervalSeconds ?? 120),
    referenceDocUrls: Array.isArray(watch?.referenceDocUrls) ? watch.referenceDocUrls.join('\n') : '',

    gitBaseBranch: git.baseBranch ?? 'develop',
    gitTargetBranch: git.targetBranch ?? 'develop',
    gitBranchPrefix: git.branchPrefix ?? 'fix/bug-',
    gitRemote: git.remote ?? 'origin',
    gitAllowProtectedTargets: Boolean(git.allowProtectedTargets),

    e2eMode: e2e.mode === 'deployed' ? 'deployed' : 'local',
    e2eMaxFixAttempts: String(e2e.maxFixAttempts ?? 3),
    localCommand: formatCommandInput(local.command),
    localCwd: local.cwd ?? '.',
    localTimeoutSeconds: String(local.timeoutMs ? Math.round(local.timeoutMs / 1000) : 600),

    deployedEnvironment: deployed.environment ?? '',
    deployedProvider: deployed.provider === 'command' ? 'command' : 'flux',
    deployedTargets: Array.isArray(deployed.targets) && deployed.targets.length > 0
      ? deployed.targets.map(t => ({
        repoPath: t.repoPath ?? '',
        job: t.job ?? '',
        runnerId: t.runnerId ?? '',
        targetName: t.targetName ?? '',
        endpoint: t.endpoint ?? ''
      }))
      : [emptyDeployedTarget()],
    acceptanceCommand: formatCommandInput(acceptance.command),
    acceptanceEnvironmentFile: acceptance.environmentFile ?? '',
    acceptanceScenariosFile: acceptance.scenariosFile ?? '',
    acceptanceTimeoutSeconds: String(acceptance.timeoutMs ? Math.round(acceptance.timeoutMs / 1000) : 600),

    hindsightEnabled: knowledge.hindsight?.enabled ?? true,
    markdownEnabled: knowledge.markdown?.enabled ?? true,
    markdownRootPath: knowledge.markdown?.rootPath ?? '',
    writebackEnabled: Boolean(writeback.enabled),
    writebackTargetState: writeback.targetState ?? '',
    writebackAutoCloseAlreadyFixed: writeback.autoCloseAlreadyFixed ?? true,
    writebackCloseTargetState: writeback.closeTargetState ?? ''
  };
}

function WatchCard({watch, agentCapabilities, busy, onAction, onOpenKnowledge, onEdit, onDelete}) {
  const e2eModeLabel = watch.e2e?.mode === 'deployed' ? '部署 E2E' : '本地 E2E';
  const storyIds = watch.meegle?.relatedStoryIds ?? [];
  const hasRecentDays = watch.meegle?.recentDays != null;
  let conditionLabel = null;
  if (hasRecentDays && storyIds.length > 0) {
    conditionLabel = `近 ${watch.meegle.recentDays} 天 · 需求 #${storyIds[0]}${storyIds.length > 1 ? ` 等${storyIds.length}项` : ''}`;
  } else if (hasRecentDays) {
    conditionLabel = `近 ${watch.meegle.recentDays} 天`;
  } else if (storyIds.length > 0) {
    conditionLabel = storyIds.length === 1 ? `需求 #${storyIds[0]}` : `关联 ${storyIds.length} 项需求`;
  }

  return (
    <article className="item-row task-card">
      <div className="task-card-body">
        <div className="row task-card-head">
          <h3>{watch.name || watch.slug || watch.id}</h3>
          <span className={'status ' + (watch.enabled ? 'success' : 'neutral')}>
            {watch.enabled ? '已启用' : '已暂停'}
          </span>
          <AgentAvailabilityWarning agentId={watch.agent} domain="bugWatch" backends={agentCapabilities} compact/>
        </div>

        <small className="task-meta">
          项目 {watch.projectId || '—'} · Agent {watch.agent || '—'} · Meegle {watch.meegle?.space || '—'} / {watch.meegle?.bugType || '—'}
        </small>

        <div className="chips task-tags">
          <span className="cap-chip">
            分支 {watch.git?.baseBranch || '—'} → {watch.git?.targetBranch || '—'}
          </span>
          <span className={'cap-chip' + (watch.e2e?.mode === 'deployed' ? ' enabled' : '')}>{e2eModeLabel}</span>
          <span className="cap-chip">并行上限 {watch.maxConcurrentRuns ?? 2}</span>
          {conditionLabel && <span className="cap-chip enabled">{conditionLabel}</span>}
        </div>

        <small>
          最近巡检：{watch.lastPolledAt ? formatDateTime(watch.lastPolledAt) : '尚未巡检'}
          {watch.e2e?.mode === 'deployed' && watch.e2e?.deployed?.environment ? ` · 测试环境 ${watch.e2e.deployed.environment}` : ''}
        </small>
        {watch.lastError && <small className="task-error">最近异常：{watch.lastError}</small>}
      </div>

      <div className="row task-actions">
        <button type="button" disabled={!!busy} onClick={() => onAction({action: 'poll_watch', id: watch.id}, '立即巡检')}>
          立即巡检
        </button>
        <button type="button" disabled={!!busy} onClick={() => onOpenKnowledge(watch)}>
          知识库
        </button>
        <button type="button" disabled={!!busy} onClick={() => onEdit(watch)}>
          编辑
        </button>
        <button
          type="button"
          disabled={!!busy}
          onClick={() => onAction({action: 'toggle_watch', id: watch.id, enabled: !watch.enabled}, watch.enabled ? '暂停规则' : '启用规则')}
        >
          {watch.enabled ? '暂停' : '启用'}
        </button>
        <button type="button" className="danger" disabled={!!busy} onClick={() => onDelete(watch)}>
          删除
        </button>
      </div>
    </article>
  );
}

function WatchEditorDialog({mode, watch, projects, agents, agentCapabilities, meeglePreference, projectTargets, defaultKnowledgeBaseDir, onSaved, onClose}) {
  const isEdit = mode === 'edit' && Boolean(watch);
  const [form, setForm] = useState(() => createInitialWatchForm(watch, projects, agents));
  const [saving, setSaving] = useState(false);
  const [formError, setFormError] = useState(null);
  const [presetTargetIndex, setPresetTargetIndex] = useState('');

  const projectChoices = useMemo(() => {
    const list = [...(projects ?? [])];
    if (form.projectId && !list.includes(form.projectId)) list.unshift(form.projectId);
    return list;
  }, [projects, form.projectId]);

  const agentChoices = useMemo(() => {
    const list = normalizeAgentChoices(agents);
    if (form.agent && !list.some(item => item.id === form.agent)) {
      list.unshift({id: form.agent, label: form.agent});
    }
    return list;
  }, [agents, form.agent]);

  const targetProtected = PROTECTED_BRANCHES.has(form.gitTargetBranch.trim().toLowerCase());
  const parsedLocalCmd = useMemo(() => parseCommandInput(form.localCommand), [form.localCommand]);
  const parsedAcceptanceCmd = useMemo(() => parseCommandInput(form.acceptanceCommand), [form.acceptanceCommand]);
  const presetTargets = useMemo(() => {
    const entry = projectTargets?.[form.projectId];
    if (!entry) return [];
    const items = [];
    for (const row of entry.releaseTargets ?? []) {
      items.push({
        label: `命令目标 · ${row.id || row.targetName || row.repoPath || '未命名'} (${row.environment || 'test'})`,
        environment: row.environment || '',
        provider: 'command',
        target: {
          repoPath: row.repoPath || '',
          job: '',
          runnerId: row.runnerId || '',
          targetName: row.targetName || '',
          endpoint: row.endpoint || ''
        }
      });
    }
    for (const env of entry.environments ?? []) {
      items.push({
        label: `Flux · ${env.job || env.id || '未命名'} (${env.environment || 'test'})`,
        environment: env.environment || '',
        provider: 'flux',
        target: {
          repoPath: '',
          job: env.job || '',
          runnerId: '',
          targetName: '',
          endpoint: env.host || ''
        }
      });
    }
    return items;
  }, [projectTargets, form.projectId]);

  function applyMeeglePreference() {
    if (!meeglePreference?.space) return;
    setForm(prev => ({
      ...prev,
      meegleProfile: meeglePreference.profile || prev.meegleProfile,
      meegleSpace: meeglePreference.space,
      meegleBugType: meeglePreference.types?.includes('issue')
        ? 'issue'
        : (meeglePreference.types?.[0] || prev.meegleBugType || 'issue')
    }));
  }

  function applyPresetTarget() {
    const picked = presetTargets[Number(presetTargetIndex)];
    if (!picked) return;
    setForm(prev => {
      const existing = prev.deployedTargets ?? [];
      const firstEmpty = existing.length === 1 && Object.values(existing[0]).every(v => !String(v ?? '').trim());
      return {
        ...prev,
        deployedEnvironment: prev.deployedEnvironment || picked.environment,
        deployedProvider: picked.provider,
        deployedTargets: firstEmpty ? [picked.target] : [...existing, picked.target]
      };
    });
    setPresetTargetIndex('');
  }

  function updateField(key, value) {
    setForm(prev => ({...prev, [key]: value}));
  }

  function updateTarget(index, key, value) {
    setForm(prev => ({
      ...prev,
      deployedTargets: prev.deployedTargets.map((item, idx) => (idx === index ? {...item, [key]: value} : item))
    }));
  }

  function addTarget() {
    setForm(prev => ({...prev, deployedTargets: [...prev.deployedTargets, emptyDeployedTarget()]}));
  }

  function removeTarget(index) {
    setForm(prev => ({
      ...prev,
      deployedTargets: prev.deployedTargets.length > 1
        ? prev.deployedTargets.filter((_, idx) => idx !== index)
        : [emptyDeployedTarget()]
    }));
  }

  async function handleSubmit(e) {
    e.preventDefault();
    setFormError(null);

    if (!form.name.trim()) {
      setFormError('请填写规则名称。');
      return;
    }
    if (!form.projectId.trim()) {
      setFormError('请选择或填写目标项目。');
      return;
    }
    if (!form.meegleSpace.trim() || !form.meegleBugType.trim()) {
      setFormError('请填写 Meegle 空间 Key 与缺陷类型 Key。');
      return;
    }
    if (!form.gitBaseBranch.trim() || !form.gitTargetBranch.trim()) {
      setFormError('请填写基线分支与合并目标分支。');
      return;
    }

    const payloadWatch = {
      ...(isEdit ? {id: watch.id, revision: watch.revision, slug: watch.slug} : {}),
      name: form.name.trim(),
      enabled: Boolean(form.enabled),
      projectId: form.projectId.trim(),
      repositories: splitListInput(form.repositories),
      agent: form.agent,
      maxConcurrentRuns: Math.min(10, Math.max(1, Math.round(Number(form.maxConcurrentRuns) || 2))),
      meegle: {
        profile: form.meegleProfile.trim() || 'default',
        space: form.meegleSpace.trim(),
        bugType: form.meegleBugType.trim(),
        storyType: form.meegleStoryType.trim(),
        states: splitListInput(form.meegleStates),
        excludeCompleted: Boolean(form.meegleExcludeCompleted),
        relatedToMe: Boolean(form.meegleRelatedToMe),
        relatedStoryIds: splitListInput(form.meegleRelatedStoryIds),
        relationField: form.meegleRelationField.trim(),
        query: form.meegleQuery.trim(),
        recentDays: form.meegleRecentDays.trim() ? Math.min(365, Math.max(1, Math.round(Number(form.meegleRecentDays)))) : null,
        pollIntervalSeconds: Math.min(86400, Math.max(30, Number(form.meeglePollIntervalSeconds) || 120))
      },
      referenceDocUrls: splitLinesInput(form.referenceDocUrls),
      git: {
        baseBranch: form.gitBaseBranch.trim(),
        targetBranch: form.gitTargetBranch.trim(),
        branchPrefix: form.gitBranchPrefix.trim() || 'fix/bug-',
        remote: form.gitRemote.trim() || 'origin',
        allowProtectedTargets: Boolean(form.gitAllowProtectedTargets)
      },
      e2e: {
        mode: form.e2eMode,
        maxFixAttempts: Math.min(5, Math.max(1, Number(form.e2eMaxFixAttempts) || 3)),
        local: {
          command: parsedLocalCmd,
          cwd: form.localCwd.trim() || '.',
          timeoutMs: Math.min(1800000, Math.max(1000, Math.round((Number(form.localTimeoutSeconds) || 600) * 1000)))
        },
        deployed: {
          environment: form.deployedEnvironment.trim(),
          provider: form.deployedProvider,
          targets: form.deployedTargets
            .map(target => ({
              repoPath: target.repoPath.trim(),
              job: target.job.trim(),
              runnerId: target.runnerId.trim(),
              targetName: target.targetName.trim(),
              endpoint: target.endpoint.trim()
            }))
            .filter(target => target.repoPath || target.job || target.runnerId || target.targetName || target.endpoint),
          acceptance: {
            command: parsedAcceptanceCmd,
            environmentFile: form.acceptanceEnvironmentFile.trim(),
            scenariosFile: form.acceptanceScenariosFile.trim(),
            timeoutMs: Math.max(1000, Math.round((Number(form.acceptanceTimeoutSeconds) || 600) * 1000))
          }
        }
      },
      knowledge: {
        hindsight: {enabled: Boolean(form.hindsightEnabled)},
        markdown: {
          enabled: Boolean(form.markdownEnabled),
          rootPath: form.markdownRootPath.trim()
        }
      },
      writeback: {
        enabled: Boolean(form.writebackEnabled),
        targetState: form.writebackTargetState.trim(),
        autoCloseAlreadyFixed: Boolean(form.writebackAutoCloseAlreadyFixed),
        closeTargetState: form.writebackCloseTargetState.trim()
      },
      notifyFeishu: Boolean(form.notifyFeishu)
    };

    setSaving(true);
    try {
      const result = await api('/automation/bug-watch/action', {action: 'save_watch', watch: payloadWatch});
      onSaved(result, isEdit ? '已保存哨兵规则。' : '已创建哨兵规则。');
    } catch (err) {
      setFormError(err.message);
    } finally {
      setSaving(false);
    }
  }

  return (
    <Dialog title={isEdit ? `编辑哨兵规则：${watch.name || watch.id}` : '新建哨兵规则'} close={onClose} busy={saving}>
      <div className="bug-editor-dialog">
        {formError && <p className="alert" role="alert">{formError}</p>}
        <form className="dialog-form" onSubmit={handleSubmit}>
          <fieldset className="bug-form-group">
            <legend>基础配置</legend>
            <div className="form-grid">
              <label>
                规则名称
                <input
                  value={form.name}
                  required
                  maxLength={120}
                  placeholder="例如：交易域每日缺陷哨兵"
                  onChange={e => updateField('name', e.target.value)}
                />
              </label>
              <label>
                目标项目
                {projectChoices.length > 0 ? (
                  <select value={form.projectId} required onChange={e => updateField('projectId', e.target.value)}>
                    {projectChoices.map(p => <option key={p} value={p}>{p}</option>)}
                  </select>
                ) : (
                  <input
                    value={form.projectId}
                    required
                    placeholder="请输入项目 ID"
                    onChange={e => updateField('projectId', e.target.value)}
                  />
                )}
              </label>
              <label>
                执行 Agent
                <AgentSelect
                  domain="bugWatch"
                  value={form.agent}
                  backends={agentCapabilities}
                  fallbackOptions={agentChoices}
                  onChange={next => updateField('agent', next)}
                />
              </label>
              <label>
                最大并行修复数
                <input
                  type="number"
                  min={1}
                  max={10}
                  value={form.maxConcurrentRuns}
                  onChange={e => updateField('maxConcurrentRuns', e.target.value)}
                />
              </label>
            </div>

            {meeglePreference?.space && (
              <div className="row between bug-prefill-bar">
                <small className="subtle">检测到需求中心当前空间：<code>{meeglePreference.space}</code></small>
                <button type="button" className="text-button" onClick={applyMeeglePreference}>
                  一键填入 Meegle 空间
                </button>
              </div>
            )}
            <div className="form-grid">
              <label>
                Meegle 空间
                <input
                  value={form.meegleSpace}
                  required
                  placeholder="例如：66a1..."
                  onChange={e => updateField('meegleSpace', e.target.value)}
                />
              </label>
              <label>
                缺陷类型
                <input
                  value={form.meegleBugType}
                  required
                  placeholder="例如：issue"
                  onChange={e => updateField('meegleBugType', e.target.value)}
                />
              </label>
              <label>
                最近几天
                <input
                  type="number"
                  min={1}
                  max={365}
                  value={form.meegleRecentDays}
                  placeholder="留空不限天数，例如 5"
                  onChange={e => updateField('meegleRecentDays', e.target.value)}
                />
              </label>
              <div className="bug-check-stack">
                <label className="check">
                  <input type="checkbox" checked={form.meegleRelatedToMe} onChange={e => updateField('meegleRelatedToMe', e.target.checked)}/>
                  <span>仅看与我相关</span>
                </label>
                <label className="check">
                  <input type="checkbox" checked={form.meegleExcludeCompleted} onChange={e => updateField('meegleExcludeCompleted', e.target.checked)}/>
                  <span>排除已完成</span>
                </label>
              </div>
            </div>

            <label>
              附加飞书需求文档 URL
              <textarea
                rows={2}
                value={form.referenceDocUrls}
                placeholder="每行一个飞书文档链接，例如：https://example.feishu.cn/docx/..."
                onChange={e => updateField('referenceDocUrls', e.target.value)}
              />
            </label>

            <div className="form-grid">
              <label>
                基线分支
                <input
                  value={form.gitBaseBranch}
                  required
                  placeholder="develop"
                  onChange={e => updateField('gitBaseBranch', e.target.value)}
                />
              </label>
              <label>
                合并目标分支
                <input
                  value={form.gitTargetBranch}
                  required
                  placeholder="develop"
                  onChange={e => updateField('gitTargetBranch', e.target.value)}
                />
              </label>
            </div>
            {targetProtected && !form.gitAllowProtectedTargets && (
              <p className="alert">
                当前目标分支 <code>{form.gitTargetBranch}</code> 属于受保护分支，可在「Meegle 与分支高级设置」中放行，否则合并阶段将被安全拦截。
              </p>
            )}

            <div className="bug-e2e-box">
              <div className="row between">
                <strong>E2E 验证模式</strong>
                <div className="segmented" role="group" aria-label="E2E 验证模式">
                  <button
                    type="button"
                    aria-pressed={form.e2eMode === 'local'}
                    onClick={() => updateField('e2eMode', 'local')}
                  >
                    本地命令
                  </button>
                  <button
                    type="button"
                    aria-pressed={form.e2eMode === 'deployed'}
                    onClick={() => updateField('e2eMode', 'deployed')}
                  >
                    部署后验收
                  </button>
                </div>
              </div>

              {form.e2eMode === 'local' ? (
                <label>
                  本地验证命令
                  <textarea
                    rows={2}
                    value={form.localCommand}
                    placeholder='例如：npm run test:e2e 或 ["npm", "run", "test:e2e"]'
                    onChange={e => updateField('localCommand', e.target.value)}
                  />
                  {parsedLocalCmd.length > 0 && (
                    <small className="subtle">解析参数：<code>{JSON.stringify(parsedLocalCmd)}</code></small>
                  )}
                </label>
              ) : (
                <div className="bug-e2e-box">
                  <div className="form-grid">
                    <label>
                      测试环境名
                      <input
                        value={form.deployedEnvironment}
                        placeholder="例如：test / fat / uat"
                        onChange={e => updateField('deployedEnvironment', e.target.value)}
                      />
                    </label>
                    <label>
                      发布方式
                      <select value={form.deployedProvider} onChange={e => updateField('deployedProvider', e.target.value)}>
                        <option value="flux">flux</option>
                        <option value="command">command</option>
                      </select>
                    </label>
                  </div>
                  <div className="bug-targets-block">
                    <div className="row between">
                      <strong>发布目标配置</strong>
                      <div className="row">
                        {presetTargets.length > 0 && (
                          <>
                            <select
                              aria-label="从项目配置预填目标"
                              className="bug-preset-select"
                              value={presetTargetIndex}
                              onChange={e => setPresetTargetIndex(e.target.value)}
                            >
                              <option value="">从项目配置预填…</option>
                              {presetTargets.map((item, idx) => (
                                <option key={idx} value={String(idx)}>{item.label}</option>
                              ))}
                            </select>
                            <button type="button" disabled={presetTargetIndex === ''} onClick={applyPresetTarget}>
                              填入目标
                            </button>
                          </>
                        )}
                        <button type="button" onClick={addTarget}>+ 添加目标</button>
                      </div>
                    </div>
                    <div className="bug-targets-list">
                      {form.deployedTargets.map((target, index) => (
                        <div className="bug-target-row" key={index}>
                          <div className="form-grid">
                            <label>
                              仓库路径
                              <input
                                value={target.repoPath}
                                placeholder="例如：services/order-api"
                                onChange={e => updateTarget(index, 'repoPath', e.target.value)}
                              />
                            </label>
                            <label>
                              任务名称
                              <input
                                value={target.job}
                                placeholder="例如：order-api-fat"
                                onChange={e => updateTarget(index, 'job', e.target.value)}
                              />
                            </label>
                            <label>
                              执行器 ID
                              <input
                                value={target.runnerId}
                                placeholder="可选"
                                onChange={e => updateTarget(index, 'runnerId', e.target.value)}
                              />
                            </label>
                            <label>
                              目标名称
                              <input
                                value={target.targetName}
                                placeholder="可选"
                                onChange={e => updateTarget(index, 'targetName', e.target.value)}
                              />
                            </label>
                          </div>
                          <div className="row bug-target-foot">
                            <label className="grow">
                              服务地址
                              <input
                                value={target.endpoint}
                                placeholder="例如：https://fat-order.internal"
                                onChange={e => updateTarget(index, 'endpoint', e.target.value)}
                              />
                            </label>
                            <button type="button" className="danger" onClick={() => removeTarget(index)}>移除</button>
                          </div>
                        </div>
                      ))}
                    </div>
                  </div>
                  <label>
                    远端验收命令
                    <textarea
                      rows={2}
                      value={form.acceptanceCommand}
                      placeholder='例如：node scripts/run-acceptance.mjs'
                      onChange={e => updateField('acceptanceCommand', e.target.value)}
                    />
                    {parsedAcceptanceCmd.length > 0 && (
                      <small className="subtle">解析参数：<code>{JSON.stringify(parsedAcceptanceCmd)}</code></small>
                    )}
                  </label>
                </div>
              )}
            </div>

            <div className="row bug-inline-checks">
              <label className="check">
                <input type="checkbox" checked={form.enabled} onChange={e => updateField('enabled', e.target.checked)}/>
                <span>启用自动巡检</span>
              </label>
              <label className="check">
                <input type="checkbox" checked={form.notifyFeishu} onChange={e => updateField('notifyFeishu', e.target.checked)}/>
                <span>推送飞书通知</span>
              </label>
              <label className="check">
                <input
                  type="checkbox"
                  checked={form.writebackAutoCloseAlreadyFixed}
                  onChange={e => updateField('writebackAutoCloseAlreadyFixed', e.target.checked)}
                />
                <span>已修复自动关单</span>
              </label>
            </div>
          </fieldset>

          <details className="task-advanced subtle-details">
            <summary>Meegle 与分支高级设置</summary>
            <label>
              指定子仓库（可选，留空自动发现）
              <textarea
                rows={2}
                value={form.repositories}
                placeholder="逗号或换行分隔，例如：services/order-api, apps/web-console"
                onChange={e => updateField('repositories', e.target.value)}
              />
            </label>
            <div className="form-grid">
              <label>
                Meegle Profile
                <input
                  value={form.meegleProfile}
                  placeholder="例如：default"
                  onChange={e => updateField('meegleProfile', e.target.value)}
                />
              </label>
              <label>
                需求类型
                <input
                  value={form.meegleStoryType}
                  placeholder="例如：story"
                  onChange={e => updateField('meegleStoryType', e.target.value)}
                />
              </label>
              <label>
                状态 Key
                <input
                  value={form.meegleStates}
                  placeholder="逗号分隔，例如：待处理, 处理中"
                  onChange={e => updateField('meegleStates', e.target.value)}
                />
              </label>
              <label>
                关联需求 ID
                <input
                  value={form.meegleRelatedStoryIds}
                  placeholder="逗号分隔，例如：123456, 789012"
                  onChange={e => updateField('meegleRelatedStoryIds', e.target.value)}
                />
              </label>
              <label>
                关联字段
                <input
                  value={form.meegleRelationField}
                  placeholder="例如：related_issues"
                  onChange={e => updateField('meegleRelationField', e.target.value)}
                />
              </label>
              <label>
                轮询间隔（秒）
                <input
                  type="number"
                  min={30}
                  max={86400}
                  value={form.meeglePollIntervalSeconds}
                  onChange={e => updateField('meeglePollIntervalSeconds', e.target.value)}
                />
              </label>
              <label>
                修复分支前缀
                <input
                  value={form.gitBranchPrefix}
                  placeholder="fix/bug-"
                  onChange={e => updateField('gitBranchPrefix', e.target.value)}
                />
              </label>
              <label>
                Remote
                <input
                  value={form.gitRemote}
                  placeholder="origin"
                  onChange={e => updateField('gitRemote', e.target.value)}
                />
              </label>
            </div>
            <label>
              搜索关键词
              <input
                value={form.meegleQuery}
                placeholder="可选过滤关键字或 MQL 条件"
                onChange={e => updateField('meegleQuery', e.target.value)}
              />
            </label>
            <label className="check">
              <input
                type="checkbox"
                checked={form.gitAllowProtectedTargets}
                onChange={e => updateField('gitAllowProtectedTargets', e.target.checked)}
              />
              <span>允许合并到受保护分支</span>
            </label>
          </details>

          <details className="task-advanced subtle-details">
            <summary>E2E、知识库与回写高级设置</summary>
            <div className="form-grid">
              <label>
                最大自动重试次数
                <input
                  type="number"
                  min={1}
                  max={10}
                  value={form.e2eMaxFixAttempts}
                  onChange={e => updateField('e2eMaxFixAttempts', e.target.value)}
                />
              </label>
              {form.e2eMode === 'local' ? (
                <>
                  <label>
                    本地工作目录
                    <input
                      value={form.localCwd}
                      placeholder="留空默认项目根目录"
                      onChange={e => updateField('localCwd', e.target.value)}
                    />
                  </label>
                  <label>
                    本地超时时间（秒）
                    <input
                      type="number"
                      min={1}
                      max={7200}
                      value={form.localTimeoutSeconds}
                      onChange={e => updateField('localTimeoutSeconds', e.target.value)}
                    />
                  </label>
                </>
              ) : (
                <>
                  <label>
                    验收超时时间（秒）
                    <input
                      type="number"
                      min={1}
                      max={7200}
                      value={form.acceptanceTimeoutSeconds}
                      onChange={e => updateField('acceptanceTimeoutSeconds', e.target.value)}
                    />
                  </label>
                  <label>
                    环境文件
                    <input
                      value={form.acceptanceEnvironmentFile}
                      placeholder="例如：e2e/env.fat.json"
                      onChange={e => updateField('acceptanceEnvironmentFile', e.target.value)}
                    />
                  </label>
                  <label>
                    场景文件
                    <input
                      value={form.acceptanceScenariosFile}
                      placeholder="例如：e2e/scenarios.json"
                      onChange={e => updateField('acceptanceScenariosFile', e.target.value)}
                    />
                  </label>
                </>
              )}
            </div>

            <div className="row bug-inline-checks">
              <label className="check">
                <input type="checkbox" checked={form.hindsightEnabled} onChange={e => updateField('hindsightEnabled', e.target.checked)}/>
                <span>启用 Hindsight 记忆沉淀</span>
              </label>
              <label className="check">
                <input type="checkbox" checked={form.markdownEnabled} onChange={e => updateField('markdownEnabled', e.target.checked)}/>
                <span>启用本地 Markdown 知识库</span>
              </label>
            </div>
            <label>
              Markdown 知识库自定义路径
              <input
                value={form.markdownRootPath}
                disabled={!form.markdownEnabled}
                placeholder={defaultKnowledgeBaseDir ? `留空默认存放在 ${defaultKnowledgeBaseDir}` : '留空将默认存放在系统状态目录'}
                onChange={e => updateField('markdownRootPath', e.target.value)}
              />
            </label>

            <div className="bug-writeback-box">
              <label className="check">
                <input type="checkbox" checked={form.writebackEnabled} onChange={e => updateField('writebackEnabled', e.target.checked)}/>
                <span>启用 Meegle 手动回写草稿（仅生成预览，需人工确认）</span>
              </label>
              <div className="form-grid">
                <label>
                  回写目标状态
                  <input
                    value={form.writebackTargetState}
                    disabled={!form.writebackEnabled}
                    placeholder="例如：已修复 / 待回归"
                    onChange={e => updateField('writebackTargetState', e.target.value)}
                  />
                </label>
                <label>
                  自动关单目标状态
                  <input
                    value={form.writebackCloseTargetState}
                    disabled={!form.writebackAutoCloseAlreadyFixed}
                    placeholder="留空则自动推进至已关闭/已修复"
                    onChange={e => updateField('writebackCloseTargetState', e.target.value)}
                  />
                </label>
              </div>
            </div>
          </details>

          <footer>
            <button type="button" onClick={onClose}>取消</button>
            <button type="submit" className="primary" disabled={saving}>
              {isEdit ? '保存规则' : '创建规则'}
            </button>
          </footer>
        </form>
      </div>
    </Dialog>
  );
}

function DeleteWatchDialog({watch, onDeleted, onClose}) {
  const [deleting, setDeleting] = useState(false);
  const [error, setError] = useState(null);

  async function confirmDelete() {
    setDeleting(true);
    setError(null);
    try {
      const result = await api('/automation/bug-watch/action', {action: 'delete_watch', id: watch.id});
      onDeleted(result, '已删除哨兵规则。');
    } catch (err) {
      setError(err.message);
    } finally {
      setDeleting(false);
    }
  }

  return (
    <Dialog title="删除哨兵规则" close={onClose} busy={deleting}>
      {error && <p className="alert" role="alert">{error}</p>}
      <p>
        确定要删除缺陷哨兵规则 <strong>{watch.name || watch.id}</strong> 吗？删除后将停止自动巡检该规则，此操作不可撤销。
      </p>
      <footer>
        <button type="button" onClick={onClose}>取消</button>
        <button type="button" className="danger" disabled={deleting} onClick={confirmDelete}>确认删除</button>
      </footer>
    </Dialog>
  );
}

function extractPreviewFields(preview, fallbackTargetState = '') {
  if (!preview) return {comment: '', targetState: fallbackTargetState || ''};
  if (typeof preview === 'string') return {comment: preview, targetState: fallbackTargetState || ''};
  return {
    comment: preview.comment ?? preview.body ?? preview.text ?? '',
    targetState: preview.targetState ?? fallbackTargetState ?? ''
  };
}

function PipelineStepper({run}) {
  const activeKey = TERMINAL_STATES.has(run.state) ? (run.interruptedState || run.state) : run.state;
  const activeIdx = PIPELINE_STAGES.findIndex(stage => stage.key === activeKey);
  const completedAll = run.state === 'completed';

  return (
    <ol className="bug-stages" aria-label="修复流水线阶段">
      {PIPELINE_STAGES.map((stage, index) => {
        const isSkipped = stage.key === 'deploying' && run.e2eMode === 'local';
        let statusClass = '';
        if (completedAll) {
          statusClass = isSkipped ? 'is-skipped' : 'is-done';
        } else if (stage.key === activeKey) {
          statusClass = TERMINAL_STATES.has(run.state) ? 'is-stopped' : 'is-active';
        } else if (activeIdx > index) {
          statusClass = isSkipped ? 'is-skipped' : 'is-done';
        }
        return (
          <li key={stage.key} className={'bug-stage ' + statusClass}>
            <span className="bug-stage-index">{index + 1}</span>
            <span>{stage.label}{isSkipped ? '（跳过）' : ''}</span>
          </li>
        );
      })}
    </ol>
  );
}

function RunDetailDialog({runSummary, watches, onUpdated, onClose}) {
  const [run, setRun] = useState(runSummary);
  const [loading, setLoading] = useState(true);
  const [busyAction, setBusyAction] = useState(null);
  const [error, setError] = useState(null);
  const [notice, setNotice] = useState(null);

  const watch = useMemo(() => (watches ?? []).find(w => w.id === run?.watchId), [watches, run?.watchId]);
  const initialPreview = useMemo(
    () => extractPreviewFields(run?.writebackPreview, watch?.writeback?.targetState),
    [run?.writebackPreview, watch?.writeback?.targetState]
  );
  const [comment, setComment] = useState(initialPreview.comment);
  const [targetState, setTargetState] = useState(initialPreview.targetState);

  useEffect(() => {
    setComment(initialPreview.comment);
    setTargetState(initialPreview.targetState);
  }, [initialPreview.comment, initialPreview.targetState]);

  async function loadRunDetail() {
    setLoading(true);
    setError(null);
    try {
      const result = await api('/automation/bug-watch/runs/' + encodeURIComponent(runSummary.id));
      if (result?.run) setRun(result.run);
    } catch (err) {
      setError(err.message);
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    void loadRunDetail();
  }, [runSummary.id]);

  async function runAction(body, label) {
    setBusyAction(label);
    setError(null);
    setNotice(null);
    try {
      const result = await api('/automation/bug-watch/action', body);
      if (result?.run) {
        setRun(result.run);
      } else {
        await loadRunDetail();
      }
      if (body.action === 'preview_writeback' && result?.preview && !result?.run) {
        setRun(prev => ({...prev, writebackPreview: result.preview}));
      }
      setNotice(result?.message || `已${label}。`);
      onUpdated(result);
    } catch (err) {
      setError(err.message);
    } finally {
      setBusyAction(null);
    }
  }

  const stateMeta = getRunStateMeta(run.state);
  const workItemHref = safeHttpUrl(run.workItemUrl);
  const isAlreadyFixed = run.resolution === 'already_fixed' || Boolean(run.alreadyFixed);
  const writebackVisible =
    run.state === 'completed' &&
    (Boolean(watch?.writeback?.enabled) || Boolean(run.writebackPreview) || Boolean(run.writebackState));
  const attempts = Array.isArray(run.e2eAttempts) ? run.e2eAttempts : [];
  const deployResults = Array.isArray(run.deployResults) ? run.deployResults : (run.deployResults ? [run.deployResults] : []);
  const mergeResults = Array.isArray(run.mergeResults) ? run.mergeResults : (run.mergeResults ? [run.mergeResults] : []);
  const affectedRepos = Array.isArray(run.affectedRepos) ? run.affectedRepos : [];
  const affectedFiles = Array.isArray(run.affectedFiles) ? run.affectedFiles : [];
  const closeSteps = Array.isArray(run.closeResult?.steps) ? run.closeResult.steps : [];

  return (
    <Dialog title={`BUG-${run.workItemId} ${run.bugTitle || '缺陷修复详情'}`} close={onClose} busy={!!busyAction}>
      <div className="bug-run-detail-dialog">
        <div className="row between bug-run-detail-head">
          <div className="row">
            <span className={'status' + (stateMeta.tone ? ' ' + stateMeta.tone : '')}>{stateMeta.label}</span>
            {isAlreadyFixed && (
              <span className="cap-chip enabled">
                已核实解决{run.closeResult?.finalStateName ? ` · ${run.closeResult.finalStateName}` : ''}
              </span>
            )}
            {run.confidence != null && <span className="cap-chip">置信度 {String(run.confidence)}</span>}
            {workItemHref && (
              <a href={workItemHref} target="_blank" rel="noopener noreferrer">在 Meegle 中查看</a>
            )}
          </div>
          <button type="button" disabled={loading || !!busyAction} onClick={loadRunDetail}>刷新详情</button>
        </div>

        <PipelineStepper run={run}/>

        {loading && <p className="subtle" role="status">正在加载完整运行详情…</p>}
        {notice && <p className="subtle" role="status">{notice}</p>}
        {error && <p className="alert" role="alert">{error}</p>}
        {run.error && <p className="alert" role="alert">运行异常 / 阻塞原因：{run.error}</p>}

        <dl className="task-detail-grid">
          <div><dt>所属哨兵</dt><dd>{run.watchName || run.watchId || '—'}</dd></div>
          <div><dt>目标分支</dt><dd><code>{run.targetBranch || '—'}</code></dd></div>
          <div><dt>E2E 模式</dt><dd>{run.e2eMode === 'deployed' ? '部署后 E2E' : '本地 E2E'}</dd></div>
          <div><dt>重试次数</dt><dd>{run.fixAttempt ?? 0}</dd></div>
        </dl>

        <details className="task-advanced subtle-details">
          <summary>技术信息</summary>
          <dl className="task-detail-grid">
            <div><dt>运行 ID</dt><dd><code>{run.id}</code></dd></div>
            <div><dt>所属项目</dt><dd>{run.projectId || '—'}</dd></div>
            <div><dt>修复分支</dt><dd><code>{run.fixBranch || '—'}</code></dd></div>
            <div><dt>修复 Commit</dt><dd><code>{run.fixCommit || '—'}</code></dd></div>
            <div><dt>更新时间</dt><dd>{formatDateTime(run.updatedAt || run.createdAt)}</dd></div>
          </dl>
        </details>

        <section className="task-detail-section">
          <h3>根因分析与修复方案</h3>
          {run.symptoms && (
            <div className="bug-detail-block">
              <small className="subtle">现象摘要</small>
              <p>{renderTextValue(run.symptoms)}</p>
            </div>
          )}
          <div className="bug-detail-block">
            <small className="subtle">根因定位</small>
            <p>{run.rootCause ? renderTextValue(run.rootCause) : '暂未产出根因分析'}</p>
          </div>
          {run.fixPlan && (
            <div className="bug-detail-block">
              <small className="subtle">修复计划</small>
              {typeof run.fixPlan === 'string'
                ? <Markdown text={run.fixPlan}/>
                : <pre className="task-detail-pre">{renderTextValue(run.fixPlan)}</pre>}
            </div>
          )}
          {run.prevention && (
            <div className="bug-detail-block">
              <small className="subtle">防复发建议</small>
              <p>{renderTextValue(run.prevention)}</p>
            </div>
          )}
          {run.verificationNotes && (
            <div className="bug-detail-block">
              <small className="subtle">验证说明</small>
              <p>{renderTextValue(run.verificationNotes)}</p>
            </div>
          )}
          {(affectedRepos.length > 0 || affectedFiles.length > 0) && (
            <div className="bug-detail-block">
              <small className="subtle">影响范围</small>
              {affectedRepos.length > 0 && (
                <div className="chips">
                  {affectedRepos.map(repo => <span className="cap-chip" key={repo}>{repo}</span>)}
                </div>
              )}
              {affectedFiles.length > 0 && (
                <ul className="bug-file-chips">
                  {affectedFiles.map(file => <li key={file}><code>{file}</code></li>)}
                </ul>
              )}
            </div>
          )}
        </section>

        {(isAlreadyFixed || run.alreadyFixedEvidence || run.closeResult) && (
          <section className="task-detail-section">
            <h3>已修复核验与自动关单</h3>
            {(isAlreadyFixed || run.alreadyFixedEvidence) && (
              <div className="bug-detail-block">
                <small className="subtle">已修复核验证据</small>
                {run.alreadyFixedEvidence == null || run.alreadyFixedEvidence === '' ? (
                  <p>—</p>
                ) : typeof run.alreadyFixedEvidence === 'string' ? (
                  <p>{run.alreadyFixedEvidence}</p>
                ) : (
                  <pre className="task-detail-pre">{renderTextValue(run.alreadyFixedEvidence)}</pre>
                )}
              </div>
            )}
            {run.closeResult && (
              <div className="bug-detail-block">
                <small className="subtle">自动关单记录</small>
                <div className="task-run-item">
                  {typeof run.closeResult === 'string' ? (
                    <pre className="task-detail-pre">{run.closeResult}</pre>
                  ) : (
                    <>
                      <div className="row between">
                        <strong>
                          {run.closeResult.finalStateName
                            ? `最终状态：${run.closeResult.finalStateName}`
                            : '关单执行结果'}
                        </strong>
                        {run.closeResult.closed != null && (
                          <span className={'status ' + (run.closeResult.closed ? 'success' : 'neutral')}>
                            {run.closeResult.closed ? '已关闭' : '未关闭'}
                          </span>
                        )}
                      </div>
                      {run.closeResult.reason && <small>{renderTextValue(run.closeResult.reason)}</small>}
                      {run.closeResult.error && <small className="task-error">{renderTextValue(run.closeResult.error)}</small>}
                      {closeSteps.length > 0 && (
                        <ol className="bug-file-chips">
                          {closeSteps.map((step, idx) => {
                            if (typeof step === 'string') return <li key={idx}>{step}</li>;
                            const label = [
                              step?.fromStateName || step?.fromState || step?.from,
                              step?.toStateName || step?.toState || step?.targetState || step?.stateName || step?.to || step?.name || step?.label
                            ].filter(Boolean).join(' → ');
                            const detail = step?.error || step?.status || step?.state;
                            return (
                              <li key={idx}>
                                {label ? (
                                  <>
                                    <span>{label}</span>
                                    {detail && <small className={step?.error ? 'task-error' : 'subtle'}> ({String(detail)})</small>}
                                  </>
                                ) : (
                                  <code>{JSON.stringify(step)}</code>
                                )}
                              </li>
                            );
                          })}
                        </ol>
                      )}
                      {!run.closeResult.finalStateName && !run.closeResult.reason && !run.closeResult.error && closeSteps.length === 0 && (
                        <pre className="task-detail-pre">{renderTextValue(run.closeResult)}</pre>
                      )}
                    </>
                  )}
                </div>
              </div>
            )}
          </section>
        )}

        {(run.e2eResult || attempts.length > 0) && (
          <section className="task-detail-section">
            <h3>E2E 验证记录</h3>
            {run.e2eResult && (
              <div className="task-run-item">
                <div className="row between">
                  <strong>最近 E2E 结果</strong>
                  {typeof run.e2eResult === 'object' && run.e2eResult.passed != null && (
                    <span className={'status ' + (run.e2eResult.passed ? 'success' : 'attention')}>
                      {run.e2eResult.passed ? '通过' : '未通过'}
                    </span>
                  )}
                </div>
                {typeof run.e2eResult === 'string'
                  ? <pre className="task-detail-pre">{run.e2eResult}</pre>
                  : (
                    <>
                      {run.e2eResult.summary && <p>{run.e2eResult.summary}</p>}
                      {(run.e2eResult.output || run.e2eResult.stdout || run.e2eResult.stderr) ? (
                        <details>
                          <summary>展开 E2E 输出日志</summary>
                          <pre className="task-detail-pre">
                            {[run.e2eResult.output, run.e2eResult.stdout, run.e2eResult.stderr].filter(Boolean).join('\n')}
                          </pre>
                        </details>
                      ) : !run.e2eResult.summary && (
                        <pre className="task-detail-pre">{renderTextValue(run.e2eResult)}</pre>
                      )}
                    </>
                  )}
              </div>
            )}
            {attempts.length > 0 && (
              <div className="task-runs-list">
                {attempts.map((attempt, idx) => {
                  const passed = attempt?.passed ?? attempt?.ok ?? attempt?.success;
                  const output = attempt?.output || attempt?.logs || [attempt?.stdout, attempt?.stderr].filter(Boolean).join('\n');
                  return (
                    <article className="task-run-item" key={idx}>
                      <div className="row between">
                        <span>第 {attempt?.attempt ?? idx + 1} 次尝试{attempt?.durationMs ? ` · ${(attempt.durationMs / 1000).toFixed(1)}s` : ''}</span>
                        {passed != null && (
                          <span className={'status ' + (passed ? 'success' : 'attention')}>
                            {passed ? '通过' : '失败'}
                          </span>
                        )}
                      </div>
                      {attempt?.summary && <small>{renderTextValue(attempt.summary)}</small>}
                      {attempt?.error && <small className="task-error">{renderTextValue(attempt.error)}</small>}
                      {output && (
                        <details>
                          <summary>查看本次 E2E 输出</summary>
                          <pre className="task-detail-pre">{renderTextValue(output)}</pre>
                        </details>
                      )}
                    </article>
                  );
                })}
              </div>
            )}
          </section>
        )}

        {deployResults.length > 0 && (
          <section className="task-detail-section">
            <h3>测试环境部署结果</h3>
            <div className="task-runs-list">
              {deployResults.map((item, idx) => {
                const state = item?.state ?? item?.status;
                const label = item?.target?.targetName || item?.target?.job || item?.targetName || item?.job || item?.repoPath || `目标 #${idx + 1}`;
                const endpoint = item?.target?.endpoint || item?.endpoint;
                return (
                  <article className="task-run-item" key={idx}>
                    <div className="row between">
                      <strong>{label}</strong>
                      {state && (
                        <span className={'status ' + (['succeeded', 'success', 'deployed', 'ok'].includes(String(state).toLowerCase()) ? 'success' : 'attention')}>
                          {DEPLOY_STATE_LABELS[String(state).toLowerCase()] ?? state}
                        </span>
                      )}
                    </div>
                    {endpoint && <small>Endpoint: <code>{endpoint}</code></small>}
                    {item?.error && <small className="task-error">{item.error}</small>}
                  </article>
                );
              })}
            </div>
          </section>
        )}

        {mergeResults.length > 0 && (
          <section className="task-detail-section">
            <h3>分支合并结果</h3>
            <div className="task-runs-list">
              {mergeResults.map((item, idx) => {
                const state = item?.state ?? item?.status;
                const repo = item?.repoRoot || item?.repoPath || item?.repo || `仓库 #${idx + 1}`;
                const commit = item?.mergeCommit || item?.commit;
                const ok = state === 'merged' || state === 'already_merged' || state === 'ok' || item?.merged === true;
                return (
                  <article className="task-run-item" key={idx}>
                    <div className="row between">
                      <span><code>{repo}</code></span>
                      {state && (
                        <span className={'status ' + (ok ? 'success' : 'attention')}>
                          {state === 'merged' ? '已合并' : state === 'already_merged' ? '已包含' : state}
                        </span>
                      )}
                    </div>
                    {(item?.targetBranch || commit) && (
                      <small className="subtle">
                        {item.targetBranch && `目标分支 ${item.targetBranch}`}
                        {item.targetBranch && commit && ' · '}
                        {commit && <>Commit <code>{commit}</code></>}
                      </small>
                    )}
                    {Array.isArray(item?.conflictedFiles) && item.conflictedFiles.length > 0 && (
                      <small className="task-error">冲突文件：{item.conflictedFiles.join(', ')}</small>
                    )}
                    {item?.error && <small className="task-error">{item.error}</small>}
                  </article>
                );
              })}
            </div>
          </section>
        )}

        {run.knowledgeResult && (
          <section className="task-detail-section">
            <h3>知识库沉淀结果</h3>
            <div className="task-run-item">
              {typeof run.knowledgeResult === 'string' ? (
                <p>{run.knowledgeResult}</p>
              ) : (
                <>
                  <div className="chips">
                    <span className={'cap-chip' + (run.knowledgeResult.hindsightSaved ? ' enabled' : '')}>
                      Hindsight: {run.knowledgeResult.hindsightSaved ? '已写入' : run.knowledgeResult.hindsightError ? '写入失败' : '未启用'}
                    </span>
                    {run.knowledgeResult.root && (
                      <span className="cap-chip enabled">Markdown 目录: {run.knowledgeResult.root}</span>
                    )}
                  </div>
                  {run.knowledgeResult.hindsightError && (
                    <small className="task-error">Hindsight 异常：{run.knowledgeResult.hindsightError}</small>
                  )}
                  {Array.isArray(run.knowledgeResult.markdownFiles) && run.knowledgeResult.markdownFiles.length > 0 && (
                    <ul className="bug-file-chips">
                      {run.knowledgeResult.markdownFiles.map(file => <li key={file}><code>{file}</code></li>)}
                    </ul>
                  )}
                </>
              )}
            </div>
          </section>
        )}

        {writebackVisible && (
          <section className="task-detail-section bug-writeback-panel">
            <div className="row between">
              <h3>Meegle 回写预览与人工确认</h3>
              {run.writebackState && (
                <span className={'status ' + (['delivered', 'confirmed', 'completed'].includes(String(run.writebackState).toLowerCase()) ? 'success' : 'neutral')}>
                  {WRITEBACK_STATE_LABELS[String(run.writebackState).toLowerCase()] ?? run.writebackState}
                </span>
              )}
            </div>
            {run.writebackError && <p className="alert" role="alert">回写失败：{run.writebackError}</p>}
            <label>
              回写评论内容
              <textarea
                rows={4}
                value={comment}
                placeholder="可点击「生成预览」自动生成修复摘要，或手动编辑回写评论内容"
                onChange={e => setComment(e.target.value)}
              />
            </label>
            <label>
              目标工作项状态（可选）
              <input
                value={targetState}
                placeholder="留空则不流转状态"
                onChange={e => setTargetState(e.target.value)}
              />
            </label>
            <div className="row">
              <button
                type="button"
                disabled={!!busyAction}
                onClick={() => runAction({
                  action: 'preview_writeback',
                  id: run.id,
                  ...(comment.trim() ? {comment: comment.trim()} : {}),
                  ...(targetState.trim() ? {targetState: targetState.trim()} : {})
                }, '生成回写预览')}
              >
                生成预览
              </button>
              <button
                type="button"
                className="primary"
                disabled={!!busyAction || Boolean(run.writebackState) || !run.writebackPreview ||
                  (run.writebackPreview.comment ?? '') !== comment.trim() ||
                  (run.writebackPreview.targetState ?? '') !== targetState.trim()}
                onClick={() => void runAction({action: 'confirm_writeback', id: run.id, preview: run.writebackPreview}, '确认回写 Meegle')}
              >
                确认回写 Meegle
              </button>
            </div>
            {!run.writebackState && (!run.writebackPreview ||
              (run.writebackPreview.comment ?? '') !== comment.trim() ||
              (run.writebackPreview.targetState ?? '') !== targetState.trim()) && (
              <small className="subtle">修改评论或目标状态后，请先点击「生成预览」以核对流转选项后再确认回写。</small>
            )}
          </section>
        )}

        <footer>
          {['blocked', 'cancelled'].includes(run.state) && (
            <button type="button" disabled={!!busyAction} onClick={() => runAction({action: 'retry_run', id: run.id}, '重试')}>
              重试
            </button>
          )}
          {isRunActive(run.state) && (
            <button type="button" className="danger" disabled={!!busyAction} onClick={() => runAction({action: 'cancel_run', id: run.id}, '取消')}>
              取消运行
            </button>
          )}
          {run.state === 'unknown' && (
            <button type="button" disabled={!!busyAction} onClick={() => runAction({action: 'inspect_run', id: run.id}, '核实远端')}>
              核实远端
            </button>
          )}
          <button type="button" onClick={onClose}>关闭</button>
        </footer>
      </div>
    </Dialog>
  );
}

function sortKnowledgeFiles(files) {
  const rank = path => {
    if (path === 'README.md') return 0;
    if (path === 'pitfalls.md') return 1;
    if (path.startsWith('requirements/')) return 2;
    if (path.startsWith('bugs/')) return 3;
    return 4;
  };
  return [...files].sort((a, b) => rank(a.path) - rank(b.path) || a.path.localeCompare(b.path));
}

function KnowledgeDialog({watch, onClose}) {
  const [root, setRoot] = useState(watch.resolvedKnowledgeRoot || watch.knowledge?.markdown?.rootPath || '');
  const [files, setFiles] = useState([]);
  const [selectedPath, setSelectedPath] = useState(null);
  const [fileData, setFileData] = useState(null);
  const [loadingList, setLoadingList] = useState(true);
  const [loadingFile, setLoadingFile] = useState(false);
  const [error, setError] = useState(null);

  async function loadFile(path) {
    setSelectedPath(path);
    setLoadingFile(true);
    setError(null);
    try {
      const result = await api(
        '/automation/bug-watch/knowledge/' + encodeURIComponent(watch.id) + '?path=' + encodeURIComponent(path)
      );
      if (result?.root) setRoot(result.root);
      setFileData(result?.file ?? null);
    } catch (err) {
      setError(err.message);
      setFileData(null);
    } finally {
      setLoadingFile(false);
    }
  }

  useEffect(() => {
    let active = true;
    setLoadingList(true);
    setError(null);
    api('/automation/bug-watch/knowledge/' + encodeURIComponent(watch.id))
      .then(result => {
        if (!active) return;
        if (result?.root) setRoot(result.root);
        const sorted = sortKnowledgeFiles(result?.files ?? []);
        setFiles(sorted);
        if (sorted.length > 0) {
          void loadFile(sorted[0].path);
        }
      })
      .catch(err => {
        if (active) setError(err.message);
      })
      .finally(() => {
        if (active) setLoadingList(false);
      });
    return () => { active = false; };
  }, [watch.id]);

  return (
    <Dialog title={`缺陷知识库：${watch.name || watch.id}`} close={onClose}>
      <div className="bug-knowledge-dialog">
        <p className="subtle bug-knowledge-root">
          知识库目录：<code>{root || '未生成'}</code>
        </p>
        {error && <p className="alert" role="alert">{error}</p>}
        {loadingList ? (
          <p className="subtle" role="status">正在加载知识库文件列表…</p>
        ) : files.length === 0 ? (
          <div className="empty">
            <p>该哨兵规则尚无 Markdown 知识库文件。完成首次缺陷分析或修复后将自动沉淀 <code>README.md</code>、<code>pitfalls.md</code> 与缺陷文档。</p>
          </div>
        ) : (
          <div className="bug-knowledge-layout">
            <aside className="bug-knowledge-tree" aria-label="知识库文件列表">
              {files.map(file => (
                <button
                  type="button"
                  key={file.path}
                  className={'bug-knowledge-file' + (selectedPath === file.path ? ' selected' : '')}
                  onClick={() => loadFile(file.path)}
                >
                  <span className="bug-knowledge-file-path">{file.path}</span>
                  <small>{[formatBytes(file.size), file.updatedAt ? formatDateTime(file.updatedAt) : ''].filter(Boolean).join(' · ')}</small>
                </button>
              ))}
            </aside>
            <section className="bug-knowledge-preview" aria-label="知识库内容预览">
              {loadingFile ? (
                <p className="subtle" role="status">正在读取 {selectedPath}…</p>
              ) : fileData ? (
                <>
                  <header className="row between bug-knowledge-preview-head">
                    <code>{fileData.path}</code>
                    {fileData.updatedAt && <small className="subtle">更新于 {formatDateTime(fileData.updatedAt)}</small>}
                  </header>
                  <Markdown text={fileData.content || ''}/>
                </>
              ) : (
                <p className="subtle">请从左侧选择一份知识库文档进行查看。</p>
              )}
            </section>
          </div>
        )}
        <footer>
          <button type="button" onClick={onClose}>关闭</button>
        </footer>
      </div>
    </Dialog>
  );
}

export function BugWatchPanel({refreshKey = 0} = {}) {
  const [data, setData] = useState(() => peekCache('/automation/bug-watch') ?? null);
  const [watchFilter, setWatchFilter] = useState('');
  const [busy, setBusy] = useState(null);
  const [feedback, setFeedback] = useState(null);
  const [editor, setEditor] = useState(null);
  const [deleteTarget, setDeleteTarget] = useState(null);
  const [detailRun, setDetailRun] = useState(null);
  const [knowledgeWatch, setKnowledgeWatch] = useState(null);
  const prevRefreshKey = useRef(refreshKey);

  async function loadData(selectedWatchId = watchFilter, noticeText = null, {silent = false} = {}) {
    if (!silent) setBusy('正在读取缺陷哨兵状态…');
    if (noticeText) setFeedback(null);
    try {
      const query = selectedWatchId ? '?watchId=' + encodeURIComponent(selectedWatchId) : '';
      const result = await api('/automation/bug-watch' + query);
      setData(result);
      if (noticeText) setFeedback({text: noticeText});
    } catch (err) {
      if (!silent) setFeedback({error: true, text: err.message});
    } finally {
      if (!silent) setBusy(null);
    }
  }

  useEffect(() => {
    const query = watchFilter ? '?watchId=' + encodeURIComponent(watchFilter) : '';
    const cached = peekCache('/automation/bug-watch' + query);
    if (cached) setData(cached);
    void loadData(watchFilter, null, {silent: Boolean(cached)});
  }, [watchFilter]);

  useEffect(() => {
    if (prevRefreshKey.current === refreshKey) return;
    prevRefreshKey.current = refreshKey;
    void loadData(watchFilter, null, {silent: true});
  }, [refreshKey, watchFilter]);

  async function handleAction(body, label) {
    setBusy(`正在${label}…`);
    setFeedback(null);
    try {
      const result = await api('/automation/bug-watch/action', body);
      if (Array.isArray(result?.watches) && Array.isArray(result?.runs)) {
        setData(result);
      } else {
        const query = watchFilter ? '?watchId=' + encodeURIComponent(watchFilter) : '';
        const refreshed = await api('/automation/bug-watch' + query);
        setData(refreshed);
      }
      setFeedback({text: result?.message || `已${label}。`});
    } catch (err) {
      setFeedback({error: true, text: err.message});
    } finally {
      setBusy(null);
    }
  }

  function handleMutationSaved(result, fallbackMessage) {
    setEditor(null);
    setDeleteTarget(null);
    if (Array.isArray(result?.watches) && Array.isArray(result?.runs)) {
      setData(result);
      setFeedback({text: result?.message || fallbackMessage});
    } else {
      void loadData(watchFilter, result?.message || fallbackMessage);
    }
  }

  function handleRunDetailUpdated(result) {
    if (Array.isArray(result?.watches) && Array.isArray(result?.runs)) {
      setData(result);
    } else {
      void loadData(watchFilter);
    }
  }

  const hasDialogOpen = Boolean(editor || deleteTarget || detailRun || knowledgeWatch);
  const watches = data?.watches ?? [];
  const runs = data?.runs ?? [];

  return (
    <section aria-label="缺陷哨兵">
      <div className="toolbar">
        <div className="grow bug-watch-lead">
          <small className="subtle">
            自动巡检 Meegle 缺陷，完成分析、修复、验证与知识沉淀。
          </small>
        </div>
        <button
          type="button"
          className="primary"
          disabled={!!busy || !data?.available}
          onClick={() => { setFeedback(null); setEditor({mode: 'create', watch: null}); }}
        >
          新建规则
        </button>
        <button type="button" disabled={!!busy} onClick={() => loadData(watchFilter, '已刷新。')}>
          刷新
        </button>
      </div>

      {!hasDialogOpen && (busy
        ? <p className="subtle" role="status">{busy}</p>
        : feedback && <p className={feedback.error ? 'alert' : 'subtle'} role={feedback.error ? 'alert' : 'status'}>{feedback.text}</p>
      )}

      {data && !data.available && (
        <p className="subtle">缺陷哨兵调度器当前未启用。</p>
      )}

      {data && (
        <>
          <div className="section">
            <div className="section-heading">
              <h2>哨兵规则</h2>
              <span className="count-badge">{watches.length}</span>
            </div>
            {watches.length === 0 ? (
              <div className="empty">
                <p>暂无缺陷哨兵规则。点击「新建规则」配置监测空间、目标分支与验证方式。</p>
                {data.available && (
                  <button
                    type="button"
                    className="primary"
                    disabled={!!busy}
                    onClick={() => { setFeedback(null); setEditor({mode: 'create', watch: null}); }}
                  >
                    新建规则
                  </button>
                )}
              </div>
            ) : (
              <div className="list-surface">
                {watches.map(watch => (
                  <WatchCard
                    key={watch.id}
                    watch={watch}
                    agentCapabilities={data?.agentCapabilities}
                    busy={busy}
                    onAction={handleAction}
                    onOpenKnowledge={w => { setFeedback(null); setKnowledgeWatch(w); }}
                    onEdit={w => { setFeedback(null); setEditor({mode: 'edit', watch: w}); }}
                    onDelete={w => { setFeedback(null); setDeleteTarget(w); }}
                  />
                ))}
              </div>
            )}
          </div>

          <div className="section">
            <div className="row between section-heading">
              <div className="row">
                <h2>最近缺陷修复流水线</h2>
                <span className="count-badge">{runs.length}</span>
              </div>
              {watches.length > 0 && (
                <select
                  aria-label="按哨兵规则筛选"
                  className="bug-watch-filter"
                  value={watchFilter}
                  disabled={!!busy}
                  onChange={e => setWatchFilter(e.target.value)}
                >
                  <option value="">全部哨兵规则</option>
                  {watches.map(w => <option key={w.id} value={w.id}>{w.name || w.id}</option>)}
                </select>
              )}
            </div>

            {runs.length === 0 ? (
              <div className="empty">
                <p>暂无缺陷修复运行记录。</p>
              </div>
            ) : (
              <div className="list-surface">
                {runs.map(run => {
                  const stateMeta = getRunStateMeta(run.state);
                  const workItemHref = safeHttpUrl(run.workItemUrl);
                  const isAlreadyFixed = run.resolution === 'already_fixed' || Boolean(run.alreadyFixed);
                  return (
                    <article className="item-row task-card" key={run.id}>
                      <div className="task-card-body">
                        <div className="row task-card-head">
                          <code className="task-id-code">BUG-{run.workItemId}</code>
                          <h3>{run.bugTitle || '未命名缺陷'}</h3>
                          <span className={'status' + (stateMeta.tone ? ' ' + stateMeta.tone : '')}>{stateMeta.label}</span>
                          {isAlreadyFixed && (
                            <span className="cap-chip enabled">
                              已核实解决{run.closeResult?.finalStateName ? ` · ${run.closeResult.finalStateName}` : ''}
                            </span>
                          )}
                          {workItemHref && (
                            <a href={workItemHref} target="_blank" rel="noopener noreferrer">Meegle</a>
                          )}
                        </div>
                        <small className="task-meta">
                          {run.watchName || run.watchId || '—'} · {run.e2eMode === 'deployed' ? '部署后 E2E' : '本地 E2E'} · 尝试 {run.fixAttempt ?? 0} 次 · 目标分支 <code>{run.targetBranch || '—'}</code>
                        </small>
                        {run.error ? (
                          <small className="task-error">阻塞原因：{run.error}</small>
                        ) : run.rootCause ? (
                          <p className="bug-run-summary">根因：{renderTextValue(run.rootCause)}</p>
                        ) : null}
                        <small>
                          创建于 {formatDateTime(run.createdAt)} · 更新于 {formatDateTime(run.updatedAt)}
                        </small>
                      </div>
                      <div className="row task-actions">
                        <button type="button" disabled={!!busy} onClick={() => setDetailRun(run)}>
                          详情
                        </button>
                        {['blocked', 'cancelled'].includes(run.state) && (
                          <button type="button" disabled={!!busy} onClick={() => handleAction({action: 'retry_run', id: run.id}, '重试')}>
                            重试
                          </button>
                        )}
                        {isRunActive(run.state) && (
                          <button type="button" className="danger" disabled={!!busy} onClick={() => handleAction({action: 'cancel_run', id: run.id}, '取消')}>
                            取消
                          </button>
                        )}
                        {run.state === 'unknown' && (
                          <button type="button" disabled={!!busy} onClick={() => handleAction({action: 'inspect_run', id: run.id}, '核实远端')}>
                            核实远端
                          </button>
                        )}
                      </div>
                    </article>
                  );
                })}
              </div>
            )}
          </div>
        </>
      )}

      {editor && (
        <WatchEditorDialog
          mode={editor.mode}
          watch={editor.watch}
          projects={data?.projects}
          agents={data?.agents}
          agentCapabilities={data?.agentCapabilities}
          meeglePreference={data?.meeglePreference}
          projectTargets={data?.projectTargets}
          defaultKnowledgeBaseDir={data?.defaultKnowledgeBaseDir}
          onSaved={handleMutationSaved}
          onClose={() => setEditor(null)}
        />
      )}

      {deleteTarget && (
        <DeleteWatchDialog
          watch={deleteTarget}
          onDeleted={handleMutationSaved}
          onClose={() => setDeleteTarget(null)}
        />
      )}

      {detailRun && (
        <RunDetailDialog
          runSummary={detailRun}
          watches={watches}
          onUpdated={handleRunDetailUpdated}
          onClose={() => setDetailRun(null)}
        />
      )}

      {knowledgeWatch && (
        <KnowledgeDialog
          watch={knowledgeWatch}
          onClose={() => setKnowledgeWatch(null)}
        />
      )}
    </section>
  );
}

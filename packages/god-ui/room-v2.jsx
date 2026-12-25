import React, { useEffect, useMemo, useRef, useState } from 'react';
import { api, apiWithMeta, requestKey } from './api.mjs';
import { AgentSelect, pickPreferredAgent, useAgentCapabilities } from './agent-select.jsx';
import { Dialog, Markdown } from './components.jsx';
import { MemoryRecallChip } from './memory-chip.jsx';
import { createThreadLedger, sendKey } from './thread-ledger.mjs';

const BACKEND_LABELS = { codex: 'Codex', claude: 'Claude', agy: 'AGY' };
const ROLE_LABELS = { coordinator: '协调员', worker: '协作者', verifier: '验收员' };
const BUILTIN_PLAYBOOKS = [
  { id: 'general', name: '通用协作', description: '单协调员起手，按需自主拆解与召集成员。', completionPolicy: { requireVerifier: false } },
  { id: 'investigate', name: '只读排查', description: '只读定位根因并输出文件路径、行号与调用链证据，不修改代码。', completionPolicy: { requireVerifier: false } },
  { id: 'feature-review', name: '开发 + 独立验收', description: '隔离 worktree 编写改动，合并后由独立验收员核验 diff 与测试。', completionPolicy: { requireVerifier: true } },
  { id: 'compare-review', name: '双视角评审', description: '并行从架构风险与最小实现两个视角独立审阅并汇总结论。', completionPolicy: { requireVerifier: false } },
  { id: 'race', name: '竞速择优（Race）', description: '多位协作者在各自独立 worktree 并行实现同一目标，由独立验收员横向对比择优。', completionPolicy: { requireVerifier: true } },
];
const ASK_KIND_LABELS = {
  question: '待确认问题',
  conflict: '路径冲突决策',
  budget: '预算熔断',
  approval: '人工审批',
};
const PLAYBOOK_NAMES = Object.fromEntries(BUILTIN_PLAYBOOKS.map(p => [p.id, p.name]));
const MEMBER_STATE_LABELS = {
  working: '工作中',
  queued: '排队中',
  idle: '休眠中',
  stopped: '已停止',
  killed: '已移除',
};
const ROOM_STATE_LABELS = {
  active: '进行中',
  paused: '已暂停',
  verifying: '验收中',
  completed: '已完成',
  cancelled: '已取消',
};
const ROOM_STATE_TONE = {
  active: '',
  paused: 'attention',
  verifying: '',
  completed: 'success',
  cancelled: 'neutral',
};
const MSG_KIND_LABELS = {
  chat: '讨论',
  brief: '分工',
  handoff: '交接',
  verdict: '验收结论',
  notice: '进展同步',
};
const UNCERTAIN_CODES = ['connection_lost', 'operation_unconfirmed', 'invalid_response'];

function cleanModel(model) {
  if (!model || model === 'default') return '';
  return String(model);
}

function formatAgentBadge(member) {
  if (!member) return '';
  const backend = BACKEND_LABELS[member.backend] ?? member.backend ?? '';
  const model = cleanModel(member.model);
  return [backend, model].filter(Boolean).join(' · ');
}

function messageKindLabel(kind, senderKind) {
  if (kind === 'notice') return senderKind === 'system' ? '系统通知' : '进展同步';
  return MSG_KIND_LABELS[kind] ?? kind;
}

function isSystemFailureBody(body) {
  return /启动失败|执行结束（(?:failed|interrupted|unknown)|后端连接中断|执行连接失败/.test(String(body || ''));
}

function extractMentions(text) {
  const found = [];
  const seen = new Set();
  const re = /(?:^|[\s(（\[【,，:：])@([a-zA-Z0-9_-]+)/g;
  let match;
  while ((match = re.exec(text)) !== null) {
    const name = match[1];
    if (!seen.has(name)) {
      seen.add(name);
      found.push(name);
    }
  }
  return found;
}

function formatTime(value) {
  if (!value) return '';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return String(value);
  const now = new Date();
  if (date.toDateString() === now.toDateString()) {
    return date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
  }
  return date.toLocaleString([], { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });
}

function pickDefaultBackend(project, ctxBackends) {
  return pickPreferredAgent('room2', project?.executor, ctxBackends);
}

export function Room2StartForm({
  projects = [],
  playbooks = null,
  initialProjectId = '',
  initialDirectory = '',
  initialTitle = '',
  initialGoal = '',
  sourceKey = null,
  requirementRef = null,
  notifyFeishu: initialNotify = true,
  onStarted,
  compact = false,
  onCancel,
}) {
  const { backends: ctxBackends } = useAgentCapabilities();
  const playbookList = Array.isArray(playbooks) && playbooks.length ? playbooks : BUILTIN_PLAYBOOKS;
  const initialProject = projects.find(p => p.id === initialProjectId) ?? projects[0];
  const [projectId, setProjectId] = useState(initialProjectId || initialProject?.id || '');
  const [directory, setDirectory] = useState(
    initialDirectory || initialProject?.directory || initialProject?.root || ''
  );
  const [title, setTitle] = useState(initialTitle);
  const [goal, setGoal] = useState(initialGoal);
  const [playbookId, setPlaybookId] = useState('');
  const [coordinatorBackend, setCoordinatorBackend] = useState(() => pickDefaultBackend(initialProject, ctxBackends));
  const selectedPlaybook = playbookList.find(p => p.id === playbookId) ?? null;
  const [coordinatorModel, setCoordinatorModel] = useState('');
  const [notifyFeishu, setNotifyFeishu] = useState(initialNotify !== false);
  const [busy, setBusy] = useState(false);
  const [choosingDir, setChoosingDir] = useState(false);
  const [error, setError] = useState(null);
  const [unconfirmed, setUnconfirmed] = useState(false);

  const pendingKeyRef = useRef(null);
  const bridge = globalThis.webkit?.messageHandlers?.godDirectories;

  useEffect(() => {
    if (compact || projectId || !projects.length) return;
    const first = projects.find(p => p.id === initialProjectId) ?? projects[0];
    if (!first) return;
    setProjectId(first.id);
    if (!directory) setDirectory(first.directory || first.root || '');
    setCoordinatorBackend(pickDefaultBackend(first, ctxBackends));
  }, [compact, projects, projectId, initialProjectId, directory, ctxBackends]);

  const effectiveProjectId = compact ? initialProjectId : projectId;
  const effectiveDirectory = (compact ? initialDirectory : directory).trim();
  const effectiveTitle = (compact ? initialTitle : title).trim();
  const effectiveGoal = (compact ? initialGoal : goal).trim();
  const effectiveNotify = compact ? initialNotify !== false : notifyFeishu;
  const selectedProject = projects.find(p => p.id === effectiveProjectId);

  const canSubmit = Boolean(effectiveProjectId && effectiveDirectory && effectiveTitle && effectiveGoal && !busy);

  function resetRetryState() {
    pendingKeyRef.current = null;
    setUnconfirmed(false);
  }

  function handleProjectChange(nextId) {
    setProjectId(nextId);
    const nextProject = projects.find(p => p.id === nextId);
    if (nextProject) {
      setDirectory(nextProject.directory || nextProject.root || '');
      setCoordinatorBackend(pickDefaultBackend(nextProject, ctxBackends));
    }
    resetRetryState();
  }

  async function chooseDirectory() {
    if (!bridge || !selectedProject) return;
    setChoosingDir(true);
    setError(null);
    try {
      const picked = await bridge.postMessage({ root: selectedProject.root || directory || '/' });
      if (!picked) return;
      const validated = await api('/directories/validate', { projectId: selectedProject.id, path: picked });
      setDirectory(validated.path);
      resetRetryState();
    } catch (e) {
      setError(e);
    } finally {
      setChoosingDir(false);
    }
  }

  async function handleSubmit(event) {
    event?.preventDefault?.();
    if (!canSubmit) return;
    setBusy(true);
    setError(null);
    const key = pendingKeyRef.current || requestKey();
    pendingKeyRef.current = key;

    const payload = {
      projectId: effectiveProjectId,
      title: effectiveTitle,
      goal: effectiveGoal,
      directory: effectiveDirectory,
      coordinatorBackend,
      ...(coordinatorModel.trim() ? { coordinatorModel: coordinatorModel.trim() } : {}),
      ...(playbookId ? { playbookId } : {}),
      ...(sourceKey ? { sourceKey } : {}),
      ...(requirementRef ? { requirementRef } : {}),
      notifyFeishu: effectiveNotify,
      requestKey: key,
    };

    try {
      const result = await api('/rooms/v2/start', payload);
      pendingKeyRef.current = null;
      setUnconfirmed(false);
      onStarted?.(result.deliveryId);
    } catch (e) {
      setError(e);
      if (UNCERTAIN_CODES.includes(e.code)) {
        setUnconfirmed(true);
      } else {
        pendingKeyRef.current = null;
      }
    } finally {
      setBusy(false);
    }
  }

  if (compact) {
    return (
      <section className="room-setup room2-start room2-start-compact" aria-label="小黑屋 Swarm 启动配置">
        <div className="room2-start-head">
          <div>
            <h3>小黑屋 · Swarm 协作</h3>
            <p className="subtle">单协调员率先启动并拆解目标，按需在执行中动态召集协作者与验收员。</p>
          </div>
          <span className="cap-chip enabled">Swarm</span>
        </div>

        {error && <p className="alert" role="alert">{error.message}</p>}
        {unconfirmed && (
          <p className="alert">
            上次启动结果尚未确认，可点击「重试启动」以原请求键核对或幂等创建，避免重复建房。
          </p>
        )}

        <div className="room2-start-summary">
          <span><strong>项目：</strong>{effectiveProjectId || '未选择'}</span>
          <span><strong>目录：</strong><code>{effectiveDirectory || '未指定'}</code></span>
        </div>

        <fieldset className="room2-start-fieldset" disabled={busy}>
          <div className="room2-start-meta">
            <label>
              协调员 Agent
              <AgentSelect
                domain="room2"
                value={coordinatorBackend}
                onChange={next => { setCoordinatorBackend(next); resetRetryState(); }}
              />
            </label>
            <label>
              协作剧本
              <select
                aria-label="协作剧本"
                value={playbookId}
                onChange={e => { setPlaybookId(e.target.value); resetRetryState(); }}
              >
                <option value="">通用协作（默认）</option>
                {playbookList.filter(p => p.id !== 'general').map(p => (
                  <option key={p.id} value={p.id}>{p.name}</option>
                ))}
              </select>
            </label>
            <label>
              模型 ID（可选）
              <input
                value={coordinatorModel}
                placeholder="默认模型"
                onChange={e => { setCoordinatorModel(e.target.value); resetRetryState(); }}
              />
            </label>
          </div>
          {selectedPlaybook && (
            <p className="subtle room2-playbook-hint">
              {selectedPlaybook.description}
              {selectedPlaybook.completionPolicy?.requireVerifier ? ' · 要求独立验收员发布结论后方可收口。' : ''}
            </p>
          )}
        </fieldset>

        <footer className="room2-start-foot">
          <span className="subtle">需求正文将作为房间目标注入公开协作板。</span>
          <button
            type="button"
            className="primary"
            disabled={!canSubmit}
            onClick={handleSubmit}
          >
            {busy ? '正在启动…' : unconfirmed ? '使用原请求键重试启动' : '一键启动小黑屋'}
          </button>
        </footer>
      </section>
    );
  }

  return (
    <section className="panel room2-start" aria-label="直接发起小黑屋">
      <div className="room2-start-head">
        <div>
          <h2>发起新小黑屋（Swarm）</h2>
          <p className="subtle">指定项目与目标后，主协调员将立即就位并自主召集所需协作者。</p>
        </div>
        {onCancel && (
          <button type="button" className="text-button" onClick={onCancel} disabled={busy}>
            收起
          </button>
        )}
      </div>

      {error && <p className="alert" role="alert">{error.message}</p>}
      {unconfirmed && (
        <p className="alert">
          上次启动响应超时或中断；点击重试将复用同一请求键，服务端会保证幂等不重复创建。
        </p>
      )}

      <form onSubmit={handleSubmit}>
        <fieldset className="room2-start-fieldset" disabled={busy}>
          <div className="room2-start-meta room2-start-meta-4">
            <label>
              工程项目
              {projects.length ? (
                <select value={projectId} required onChange={e => handleProjectChange(e.target.value)}>
                  <option value="">选择工程项目</option>
                  {projects.map(p => (
                    <option key={p.id} value={p.id}>{p.id}</option>
                  ))}
                </select>
              ) : (
                <input
                  value={projectId}
                  required
                  placeholder="输入项目 ID"
                  onChange={e => { setProjectId(e.target.value); resetRetryState(); }}
                />
              )}
            </label>

            <label>
              协作剧本
              <select
                aria-label="协作剧本"
                value={playbookId}
                onChange={e => { setPlaybookId(e.target.value); resetRetryState(); }}
              >
                <option value="">通用协作（默认）</option>
                {playbookList.filter(p => p.id !== 'general').map(p => (
                  <option key={p.id} value={p.id}>{p.name}</option>
                ))}
              </select>
            </label>

            <label>
              协调员 Agent
              <AgentSelect
                domain="room2"
                value={coordinatorBackend}
                onChange={next => { setCoordinatorBackend(next); resetRetryState(); }}
              />
            </label>

            <label>
              模型 ID（可选）
              <input
                value={coordinatorModel}
                placeholder="默认模型"
                onChange={e => { setCoordinatorModel(e.target.value); resetRetryState(); }}
              />
            </label>
          </div>
          {selectedPlaybook && (
            <p className="subtle room2-playbook-hint">
              {selectedPlaybook.description}
              {selectedPlaybook.completionPolicy?.requireVerifier ? ' · 要求独立验收员发布结论后方可收口。' : ''}
            </p>
          )}

          <label className="room2-start-wide">
            执行目录
            <div className="path-input-row">
              <input
                value={directory}
                required
                placeholder="/path/to/workspace"
                onChange={e => { setDirectory(e.target.value); resetRetryState(); }}
              />
              {bridge && selectedProject && (
                <button type="button" disabled={choosingDir} onClick={chooseDirectory}>
                  {choosingDir ? '选择中…' : '选择目录…'}
                </button>
              )}
            </div>
          </label>

          <label className="room2-start-wide">
            小黑屋标题
            <input
              value={title}
              required
              maxLength={200}
              placeholder="例如：重构结算对账链路并补全集成测试"
              onChange={e => { setTitle(e.target.value); resetRetryState(); }}
            />
          </label>

          <label>
            协作目标与背景说明
            <textarea
              value={goal}
              required
              rows={4}
              placeholder="描述要达成的目标、约束边界、验收标准或相关模块路径…"
              onChange={e => { setGoal(e.target.value); resetRetryState(); }}
            />
          </label>

          <label className="check">
            <input
              type="checkbox"
              checked={notifyFeishu}
              onChange={e => setNotifyFeishu(e.target.checked)}
            />
            需要处理或完成时发送飞书提醒
          </label>
        </fieldset>

        <footer className="room2-start-foot">
          <span className="subtle">启动后可在公开协作板随时 @成员 介入指导。</span>
          <div className="row">
            {onCancel && (
              <button type="button" onClick={onCancel} disabled={busy}>取消</button>
            )}
            <button type="submit" className="primary" disabled={!canSubmit}>
              {busy ? '正在启动…' : unconfirmed ? '使用原请求键重试' : '启动小黑屋'}
            </button>
          </div>
        </footer>
      </form>
    </section>
  );
}

function Room2ReceiptCard({ receipt }) {
  const [copiedBranch, setCopiedBranch] = useState(null);
  const repos = receipt.repos ?? [];
  const branches = receipt.branches ?? [];
  const verdicts = receipt.verdicts ?? [];
  const verifierVerdicts = verdicts.filter(v => v.role === 'verifier');
  const totalFiles = repos.reduce((sum, r) => sum + (r.filesChanged || 0), 0);
  const totalIns = repos.reduce((sum, r) => sum + (r.insertions || 0), 0);
  const totalDel = repos.reduce((sum, r) => sum + (r.deletions || 0), 0);

  function copyMerge(branch) {
    const cmd = `git merge --no-ff ${branch}`;
    void navigator.clipboard?.writeText?.(cmd);
    setCopiedBranch(branch);
    setTimeout(() => setCopiedBranch(cur => (cur === branch ? null : cur)), 2000);
  }

  return (
    <section className="panel room2-receipt" aria-label="交付收口清单">
      <header className="row between room2-receipt-head">
        <div className="row">
          <h2>交付收口清单</h2>
          {receipt.revision && <span className="cap-chip">v{receipt.revision}</span>}
          {receipt.playbookId && (
            <span className="cap-chip">剧本：{PLAYBOOK_NAMES[receipt.playbookId] ?? receipt.playbookId}</span>
          )}
          {verifierVerdicts.length > 0 ? (
            <span className="status success">已获独立验收（{verifierVerdicts.length}）</span>
          ) : verdicts.length > 0 ? (
            <span className="status neutral">成员自报结论（{verdicts.length}）</span>
          ) : (
            <span className="status neutral">无独立验收记录</span>
          )}
        </div>
        <div className="row">
          {(totalFiles > 0 || totalIns > 0 || totalDel > 0) && (
            <span className="cap-chip enabled">
              {totalFiles} 文件 · <span className="room2-diff-add">+{totalIns}</span> / <span className="room2-diff-del">-{totalDel}</span>
            </span>
          )}
          {branches.length > 0 && <span className="cap-chip">{branches.length} 分支</span>}
          {receipt.completedAt && <small className="subtle">{formatTime(receipt.completedAt)}</small>}
        </div>
      </header>

      {receipt.summary && <p className="room2-receipt-summary">{receipt.summary}</p>}

      {verdicts.length > 0 && (
        <div className="room2-receipt-verdicts">
          {verdicts.map(item => (
            <div className="room2-receipt-verdict" key={item.seq}>
              <div className="row between">
                <div className="row">
                  <strong>@{item.member}</strong>
                  <span className={'cap-chip' + (item.role === 'verifier' ? ' enabled' : '')}>
                    {item.role === 'verifier' ? '独立验收员' : '成员自报'}
                  </span>
                </div>
                <span className="room2-msg-seq">#{item.seq}</span>
              </div>
              <p>{item.body}</p>
            </div>
          ))}
        </div>
      )}

      {(repos.length > 0 || branches.length > 0) && (
        <details className="subtle-details" style={{ margin: 0 }}>
          <summary>
            变更文件与分支明细（{repos.length} 仓库{branches.length ? ` · ${branches.length} 分支` : ''}）
          </summary>
          {repos.map((repo, idx) => (
            <div className="room2-receipt-branch" key={repo.repoRoot || idx}>
              <div className="row between">
                <code>{repo.repoRoot}</code>
                <small className="subtle">
                  {repo.indeterminate
                    ? '基线不可确定'
                    : `${repo.filesChanged} 文件 (+${repo.insertions}/-${repo.deletions})${repo.dirtyAfter ? ' · 含未提交改动' : ''}`}
                </small>
              </div>
              {repo.files?.length > 0 && (
                <ul className="room2-receipt-files">
                  {repo.files.map(file => (
                    <li key={file.path}>
                      <code>{file.path}</code>
                      <span>
                        <span className="room2-diff-add">+{file.insertions}</span>
                        {' / '}
                        <span className="room2-diff-del">-{file.deletions}</span>
                      </span>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          ))}
          {branches.map(item => (
            <div className="room2-receipt-branch" key={item.name + ':' + item.branch}>
              <div className="row between">
                <div className="row">
                  <strong>@{item.name}</strong>
                  <code className="room2-branch-pill">{item.branch}</code>
                  <span className={'cap-chip' + (item.merged ? ' enabled' : '')}>
                    {item.merged ? '已合并' : '未合并'}
                  </span>
                  {item.removed && <span className="cap-chip">工作区已清理</span>}
                </div>
                {!item.merged && !item.removed && (
                  <button type="button" className="text-button" onClick={() => copyMerge(item.branch)}>
                    {copiedBranch === item.branch ? '已复制命令' : '复制 merge 命令'}
                  </button>
                )}
              </div>
              {!item.indeterminate && (
                <small className="subtle">
                  {item.filesChanged} 文件 (+{item.insertions}/-{item.deletions})
                </small>
              )}
            </div>
          ))}
        </details>
      )}
    </section>
  );
}

export function Room2Delivery({
  delivery: d,
  liveActivities = null,
  ledger: externalLedger = null,
  syncReason = 'snapshot',
  refresh,
  back,
  perform,
}) {
  const internalLedgersRef = useRef(new Map());
  const ledger = useMemo(() => {
    if (externalLedger) return externalLedger;
    const key = d.id || '__default__';
    let instance = internalLedgersRef.current.get(key);
    if (!instance) {
      instance = createThreadLedger({
        onVanishGuard: violation => {
          console.error('[darwin:room2:vanish-guard] healed unexpected live message drop', {
            roomId: d.id,
            lostKeys: violation.lostKeys,
            context: violation.context,
          });
        },
      });
      internalLedgersRef.current.set(key, instance);
    }
    return instance;
  }, [externalLedger, d.id]);

  const [roomSnapshot, setRoomSnapshot] = useState(null);
  const [messages, setMessages] = useState(() =>
    ledger.reconcileMessages([], d.messages ?? [], { requestedAt: Date.now(), reason: 'initial' }).messages
  );
  const [syncing, setSyncing] = useState(false);
  const [msgError, setMsgError] = useState(null);
  const [boardEpoch, setBoardEpoch] = useState(0);

  const [composerText, setComposerText] = useState('');
  const [sending, setSending] = useState(false);
  const [sendError, setSendError] = useState(null);
  const [sendStatus, setSendStatus] = useState(null);
  const [unconfirmedPost, setUnconfirmedPost] = useState(null);

  const [actionError, setActionError] = useState(null);
  const [showKilled, setShowKilled] = useState(true);
  const [goalExpanded, setGoalExpanded] = useState(false);

  const [completeDialog, setCompleteDialog] = useState(false);
  const [completeSummary, setCompleteSummary] = useState('');
  const [cancelDialog, setCancelDialog] = useState(false);
  const [killTarget, setKillTarget] = useState(null);
  const [killingName, setKillingName] = useState(null);
  const [answeringAskId, setAnsweringAskId] = useState(null);
  const [askReplyText, setAskReplyText] = useState({});
  const [askError, setAskError] = useState(null);

  const [nearBottom, setNearBottom] = useState(true);
  const [hasNewBelow, setHasNewBelow] = useState(false);

  const prevDeliveryIdRef = useRef(d.id);
  const syncedSeqRef = useRef(0);
  const fetchGenRef = useRef(0);
  const boardRef = useRef(null);
  const composerRef = useRef(null);
  const postKeyRef = useRef(null);
  const prevMsgCountRef = useRef((d.messages ?? []).length);

  useEffect(() => {
    if (prevDeliveryIdRef.current === d.id) return;
    prevDeliveryIdRef.current = d.id;
    syncedSeqRef.current = 0;
    fetchGenRef.current += 1;
    postKeyRef.current = null;
    const initial = ledger.reconcileMessages([], d.messages ?? [], { requestedAt: Date.now(), reason: 'initial' }).messages;
    prevMsgCountRef.current = initial.length;
    setRoomSnapshot(null);
    setMessages(initial);
    setMsgError(null);
    setComposerText('');
    setSendError(null);
    setSendStatus(null);
    setUnconfirmedPost(null);
    setActionError(null);
    setGoalExpanded(false);
    setCompleteDialog(false);
    setCancelDialog(false);
    setKillTarget(null);
    setNearBottom(true);
    setHasNewBelow(false);
  }, [d.id, ledger]);

  useEffect(() => {
    if (!d.messages?.length) return;
    const requestedAt = ledger.getSnapshotRequestedAt?.(d) ?? ledger.getSnapshotRequestedAt?.(d.messages);
    setMessages(prev => {
      const { messages: next } = ledger.reconcileMessages(prev, d.messages, {
        requestedAt,
        reason: syncReason,
        authoritative: false,
      });
      return ledger.checkVanishGuard(prev, next, { source: 'delivery-prop', roomId: d.id }).messages;
    });
  }, [d.messages, d.id, ledger, syncReason]);

  useEffect(() => {
    if (!d.id) return;
    let live = true;
    const gen = ++fetchGenRef.current;
    const id = encodeURIComponent(d.id);

    async function syncAll() {
      setSyncing(true);
      const requestedAt = Date.now();
      try {
        const roomPromise = apiWithMeta(`/deliveries/${id}/room2`).catch(() => null);
        const startSeq = syncedSeqRef.current;
        const isFullFetch = startSeq === 0;
        let cursor = startSeq;
        const collected = [];
        let pages = 0;

        while (pages < 50) {
          pages += 1;
          const page = await api(`/deliveries/${id}/room2/messages?afterSeq=${cursor}&limit=100`);
          if (!live || gen !== fetchGenRef.current) return;
          const batch = page?.messages ?? [];
          collected.push(...batch);
          const next = page?.nextCursor;
          if (next === null || next === undefined || next <= cursor) break;
          cursor = next;
        }

        if (collected.length || isFullFetch) {
          const maxSeq = collected.reduce((m, item) => Math.max(m, item.seq ?? 0), startSeq);
          if (maxSeq > syncedSeqRef.current) syncedSeqRef.current = maxSeq;
          if (!isFullFetch) {
            const arrivedAt = Date.now();
            for (const item of collected) {
              const k = ledger.sendKey(item);
              if (k && !ledger.isSnapshotLatched(k)) ledger.noteEntryEvent(k, arrivedAt);
              ledger.markLiveWrite(item, arrivedAt);
            }
          }
          setMessages(prev => {
            const { messages: next } = ledger.reconcileMessages(prev, collected, {
              requestedAt,
              reason: isFullFetch ? syncReason : 'incremental',
              authoritative: isFullFetch,
            });
            return ledger.checkVanishGuard(prev, next, {
              source: isFullFetch ? 'room2-full-sync' : 'room2-incremental-sync',
              roomId: d.id,
              requestedAt,
            }).messages;
          });
        }

        const roomResult = await roomPromise;
        if (!live || gen !== fetchGenRef.current) return;

        const roomRes = roomResult?.data;
        if (roomRes && (roomRes.room || roomRes.roomId || roomRes.members)) {
          setRoomSnapshot(prev =>
            ledger.reconcileDeliverySnapshot(prev, roomRes, {
              requestedAt: roomResult.requestedAt ?? requestedAt,
              reason: syncReason,
            })
          );
        }
        setMsgError(null);
      } catch (e) {
        if (live && gen === fetchGenRef.current) setMsgError(e);
      } finally {
        if (live && gen === fetchGenRef.current) setSyncing(false);
      }
    }

    void syncAll();
    return () => { live = false; };
  }, [d.id, d.revision, d.room?.revision, d.room?.lastSeq, d.members, boardEpoch, ledger, syncReason]);

  useEffect(() => {
    const count = messages.length;
    if (count > prevMsgCountRef.current) {
      const el = boardRef.current;
      if (el && nearBottom) {
        requestAnimationFrame(() => {
          el.scrollTop = el.scrollHeight;
        });
        setHasNewBelow(false);
      } else if (prevMsgCountRef.current > 0) {
        setHasNewBelow(true);
      }
    }
    prevMsgCountRef.current = count;
  }, [messages.length, nearBottom]);

  const room = roomSnapshot?.room ?? (roomSnapshot?.roomId ? roomSnapshot : null) ?? d.room ?? {};
  const members = roomSnapshot?.members ?? room.members ?? d.members ?? [];
  const asks = roomSnapshot?.asks ?? room.asks ?? d.asks ?? [];
  const openAsks = useMemo(() => asks.filter(a => a.status === 'open'), [asks]);
  const conflicts = roomSnapshot?.conflicts ?? room.conflicts ?? d.conflicts ?? [];
  const lessons = roomSnapshot?.lessons ?? room.lessons ?? d.lessons ?? [];
  const budget = roomSnapshot?.budget ?? room.budget ?? d.budget ?? null;
  const usage = roomSnapshot?.usage ?? room.usage ?? d.usage ?? null;
  const coordinatorPolicy = roomSnapshot?.coordinatorPolicy ?? room.coordinatorPolicy ?? d.coordinatorPolicy ?? null;
  const roomState = room.state ?? d.state ?? 'active';
  const roomTitle = room.title || d.title;
  const roomProject = room.project || d.project;
  const roomDirectory = room.directory || d.directory;
  const repoRoots = room.repoRoots ?? [];
  const goalText = room.goal || '';
  const isLongGoal = goalText.length > 220 || goalText.split('\n').length > 4;

  const aliveMembers = useMemo(() => members.filter(m => m.state !== 'killed'), [members]);
  const killedMembers = useMemo(() => members.filter(m => m.state === 'killed'), [members]);
  const visibleMembers = showKilled ? [...aliveMembers, ...killedMembers] : aliveMembers;

  const memberMap = useMemo(() => new Map(members.map(m => [m.name, m])), [members]);
  const mentionChips = useMemo(() => {
    const list = ['coordinator', ...aliveMembers.map(m => m.name).filter(n => n !== 'coordinator'), 'all'];
    return [...new Set(list)];
  }, [aliveMembers]);

  function handleBoardScroll() {
    const el = boardRef.current;
    if (!el) return;
    const atBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 64;
    setNearBottom(atBottom);
    if (atBottom) setHasNewBelow(false);
  }

  function scrollToBottom() {
    const el = boardRef.current;
    if (!el) return;
    el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' });
    setNearBottom(true);
    setHasNewBelow(false);
  }

  function insertMention(name) {
    const token = `@${name} `;
    const el = composerRef.current;
    setComposerText(prev => {
      if (!el || typeof el.selectionStart !== 'number') {
        const sep = prev && !/\s$/.test(prev) ? ' ' : '';
        return prev + sep + token;
      }
      const start = el.selectionStart;
      const end = el.selectionEnd ?? start;
      const before = prev.slice(0, start);
      const after = prev.slice(end);
      const prefix = before && !/\s$/.test(before) ? ' ' : '';
      const nextValue = before + prefix + token + after;
      const cursor = before.length + prefix.length + token.length;
      requestAnimationFrame(() => {
        el.focus();
        el.setSelectionRange(cursor, cursor);
      });
      return nextValue;
    });
    if (!el) composerRef.current?.focus();
  }

  function toggleNotifications(enabled) {
    perform(async () => {
      await api(`/deliveries/${encodeURIComponent(d.id)}/actions`, {
        action: 'notifications',
        expectedRevision: d.revision,
        enabled,
      });
    }, '正在更新飞书提醒设置…');
  }

  function runLifecycleAction(payload, label, afterSuccess) {
    setActionError(null);
    perform(async () => {
      await api(`/deliveries/${encodeURIComponent(d.id)}/room2/actions`, payload);
      afterSuccess?.();
      setBoardEpoch(v => v + 1);
    }, label);
  }

  async function submitAskAnswer(ask, { choice, text } = {}) {
    setAskError(null);
    setAnsweringAskId(ask.askId);
    try {
      await api(`/deliveries/${encodeURIComponent(d.id)}/room2/asks/${encodeURIComponent(ask.askId)}/answer`, {
        expectedVersion: ask.version,
        ...(choice !== undefined ? { choice } : {}),
        ...(text !== undefined && String(text).trim() ? { text: String(text).trim() } : {}),
      });
      setAskReplyText(prev => {
        const next = { ...prev };
        delete next[ask.askId];
        return next;
      });
      setBoardEpoch(v => v + 1);
      refresh();
    } catch (e) {
      setAskError(e);
      setBoardEpoch(v => v + 1);
    } finally {
      setAnsweringAskId(null);
    }
  }

  async function killMember(member, force = false) {
    setActionError(null);
    setKillingName(member.name);
    try {
      await api(`/deliveries/${encodeURIComponent(d.id)}/room2/actions`, {
        action: 'kill_member',
        name: member.name,
        ...(force ? { force: true } : {}),
      });
      setKillTarget(null);
      setBoardEpoch(v => v + 1);
      refresh();
    } catch (e) {
      if (!force && e.code === 'unmerged_worktree') {
        setKillTarget({
          name: member.name,
          branch: member.branch,
          workspacePath: member.workspacePath,
          message: e.message,
        });
      } else {
        setActionError(e);
        setKillTarget(null);
      }
    } finally {
      setKillingName(null);
    }
  }

  async function submitMessage(event) {
    event?.preventDefault?.();
    const trimmed = composerText.trim();
    if (!trimmed || sending || roomState === 'cancelled') return;

    const payload = unconfirmedPost ?? (() => {
      const mentions = extractMentions(trimmed);
      const key = postKeyRef.current || requestKey();
      postKeyRef.current = key;
      return {
        text: composerText,
        mentions: mentions.length ? mentions : ['coordinator'],
        kind: 'chat',
        requestKey: key,
      };
    })();

    const optimisticId = `optimistic-${payload.requestKey}`;
    const sentAt = Date.now();
    const optimisticMsg = {
      id: optimisticId,
      requestKey: payload.requestKey,
      optimisticId,
      optimistic: true,
      pending: true,
      senderKind: 'user',
      senderName: 'user',
      kind: payload.kind,
      body: payload.text,
      mentions: payload.mentions,
      createdAt: sentAt,
    };

    ledger.clearTombstone(optimisticId);
    ledger.clearTombstone(payload.requestKey);
    ledger.markLiveWrite(optimisticMsg, sentAt);
    ledger.noteEntryEvent(optimisticMsg, sentAt);
    setMessages(prev => ledger.mergeLiveMessage(prev, optimisticMsg, { at: sentAt, markWrite: false, noteEntry: false }));
    setNearBottom(true);

    setSending(true);
    setSendError(null);
    setSendStatus(null);
    try {
      const result = await api(`/deliveries/${encodeURIComponent(d.id)}/room2/messages`, payload);
      postKeyRef.current = null;
      setUnconfirmedPost(null);
      setComposerText('');
      const confirmedAt = Date.now();
      const confirmedMsg = {
        id: result.id ?? optimisticId,
        seq: result.seq,
        requestKey: payload.requestKey,
        optimisticId,
        optimistic: false,
        pending: false,
        senderKind: 'user',
        senderName: 'user',
        kind: payload.kind,
        body: payload.text,
        mentions: payload.mentions,
        createdAt: optimisticMsg.createdAt,
      };
      if (result.id) {
        ledger.bindSendKey(result.id, payload.requestKey);
      }
      ledger.markLiveWrite(confirmedMsg, confirmedAt);
      setMessages(prev => ledger.mergeLiveMessage(prev, confirmedMsg, { at: confirmedAt, markWrite: false, noteEntry: false }));
      setSendStatus({
        seq: result.seq,
        woken: result.woken ?? [],
        queued: result.queued ?? [],
        duplicate: result.duplicate,
      });
      setNearBottom(true);
      setBoardEpoch(v => v + 1);
      refresh();
    } catch (e) {
      setSendError(e);
      if (UNCERTAIN_CODES.includes(e.code)) {
        setUnconfirmedPost(payload);
      } else {
        postKeyRef.current = null;
        ledger.addTombstone(optimisticId);
        ledger.addTombstone(payload.requestKey);
        setMessages(prev => prev.filter(m => m.id !== optimisticId && ledger.sendKey(m) !== payload.requestKey));
      }
    } finally {
      setSending(false);
    }
  }

  function discardUnconfirmed() {
    const discarded = unconfirmedPost;
    postKeyRef.current = null;
    setUnconfirmedPost(null);
    setSendError(null);
    setComposerText('');
    if (discarded?.requestKey) {
      const optId = `optimistic-${discarded.requestKey}`;
      ledger.addTombstone(optId);
      setMessages(prev => prev.filter(m => m.id !== optId));
    }
  }

  function openCompleteDialog() {
    const latestVerdict = [...messages].reverse().find(m => m.kind === 'verdict')?.body;
    setCompleteSummary(d.summary || latestVerdict || '');
    setCompleteDialog(true);
  }

  return (
    <div className="room2-delivery">
      <div className="delivery-topbar row between">
        <button type="button" className="text-button" onClick={back}>← 工作台</button>
        <div className="row room2-top-actions">
          <label className="check delivery-notify-toggle">
            <input
              type="checkbox"
              checked={d.notifyFeishu === true}
              onChange={e => toggleNotifications(e.target.checked)}
            />
            飞书提醒
          </label>
          <span className={'status ' + (ROOM_STATE_TONE[roomState] ?? '')}>
            {ROOM_STATE_LABELS[roomState] ?? roomState}
          </span>
          {(roomState === 'active' || roomState === 'verifying') && (
            <>
              <button type="button" onClick={() => runLifecycleAction({ action: 'pause' }, '正在暂停小黑屋…')}>
                暂停
              </button>
              <button type="button" className="primary" onClick={openCompleteDialog}>
                标记完成
              </button>
              <button type="button" className="danger" onClick={() => setCancelDialog(true)}>
                取消
              </button>
            </>
          )}
          {roomState === 'paused' && (
            <>
              <button type="button" className="primary" onClick={() => runLifecycleAction({ action: 'resume' }, '正在恢复小黑屋…')}>
                继续
              </button>
              <button type="button" onClick={openCompleteDialog}>
                标记完成
              </button>
              <button type="button" className="danger" onClick={() => setCancelDialog(true)}>
                取消
              </button>
            </>
          )}
        </div>
      </div>

      <header className="room2-header panel">
        <div className="room2-header-main">
          <div className="room2-title-row">
            <span className="cap-chip enabled">Swarm · room/v2</span>
            {roomProject && <span className="cap-chip">{roomProject}</span>}
            {d.playbookId && (
              <span className="cap-chip">剧本：{PLAYBOOK_NAMES[d.playbookId] ?? d.playbookId}</span>
            )}
            {d.requirementRef?.objectId && (
              <span className="cap-chip">
                来源 {d.requirementRef.type || '需求'} #{d.requirementRef.objectId}
              </span>
            )}
            {room.hopCount > 0 && <span className="cap-chip">交接 {room.hopCount} 轮</span>}
            {coordinatorPolicy?.mode === 'orchestrate_only' && (
              <span className="cap-chip">协调员只编排</span>
            )}
            {budget && usage && (
              <span className="cap-chip">
                轮次 {usage.turns}{budget.maxTurns != null ? `/${budget.maxTurns}` : ''}
                {usage.tokens > 0 || budget.maxTokens != null ? ` · Token ${usage.tokens}${budget.maxTokens != null ? `/${budget.maxTokens}` : ''}` : ''}
                {usage.costUsd > 0 || budget.maxCostUsd != null ? ` · $${usage.costUsd}${budget.maxCostUsd != null ? `/$${budget.maxCostUsd}` : ''}` : ''}
              </span>
            )}
          </div>
          <h1>{roomTitle}</h1>
          {roomDirectory && (
            <div className="room2-path-line">
              <span className="subtle">工作目录</span>
              <code>{roomDirectory}</code>
              {repoRoots.length > 1 && <span className="subtle">（含 {repoRoots.length} 个仓库）</span>}
            </div>
          )}
        </div>

        {goalText && (
          <div className="room2-goal-box">
            <div className="row between">
              <span className="room2-section-label">房间目标</span>
              {isLongGoal && (
                <button
                  type="button"
                  className="text-button"
                  onClick={() => setGoalExpanded(v => !v)}
                >
                  {goalExpanded ? '收起目标' : '展开完整目标'}
                </button>
              )}
            </div>
            <div className={'room2-goal-text' + (isLongGoal && !goalExpanded ? ' is-clamped' : '')}>
              <Markdown text={goalText} />
            </div>
          </div>
        )}
        <MemoryRecallChip projectId={roomProject} memoryRecall={d.memoryRecall} />
      </header>

      {d.receipt && <Room2ReceiptCard receipt={d.receipt} />}

      {roomState === 'active' && d.state === 'waiting' && (
        <section className="alert room2-hop-alert" role="status">
          <div className="row between">
            <div>
              <strong>小黑屋需要你的关注</strong>
              <p>{d.summary || '有成员执行失败或连接中断，请查看最新消息并在公开板回复或处理。'}</p>
            </div>
          </div>
        </section>
      )}

      {openAsks.length > 0 && (
        <section className="panel room2-asks" aria-label="待你决策">
          <div className="row between">
            <h2>待你决策（Needs You）</h2>
            <span className="count-badge">{openAsks.length} 项待处理</span>
          </div>
          {askError && <p className="alert" role="alert">{askError.message}</p>}
          {openAsks.map(ask => {
            const busy = answeringAskId === ask.askId;
            const draft = askReplyText[ask.askId] ?? '';
            return (
              <article key={ask.askId} className="room2-ask-card" data-ask-id={ask.askId} data-ask-version={ask.version}>
                <div className="row between">
                  <div className="row">
                    <span className="cap-chip enabled">{ASK_KIND_LABELS[ask.kind] ?? ask.kind}</span>
                    <strong>{ask.title}</strong>
                    <span className="cap-chip">v{ask.version}</span>
                  </div>
                  <small className="subtle">来自 @{ask.from}</small>
                </div>
                {ask.detail && <p className="subtle">{ask.detail}</p>}
                {ask.options?.length > 0 && (
                  <div className="row room2-ask-options">
                    {ask.options.map(opt => (
                      <button
                        key={opt.id}
                        type="button"
                        className={opt.id === 'end' ? 'danger' : opt.id === 'raise' ? 'primary' : ''}
                        disabled={busy}
                        title={opt.description || undefined}
                        onClick={() => submitAskAnswer(ask, { choice: opt.id })}
                      >
                        {opt.label}
                      </button>
                    ))}
                  </div>
                )}
                {(ask.meta?.allowCustom || !ask.options?.length) && (
                  <div className="row room2-ask-custom">
                    <input
                      value={draft}
                      disabled={busy}
                      placeholder="输入你的明确答复…"
                      onChange={e => setAskReplyText(prev => ({ ...prev, [ask.askId]: e.target.value }))}
                    />
                    <button
                      type="button"
                      className="primary"
                      disabled={busy || !draft.trim()}
                      onClick={() => submitAskAnswer(ask, { text: draft })}
                    >
                      {busy ? '提交中…' : '提交答复'}
                    </button>
                  </div>
                )}
              </article>
            );
          })}
        </section>
      )}

      {(conflicts.some(c => c.choice) || lessons.length > 0) && (
        <section className="panel room2-governance-notes" aria-label="冲突裁决与返工经验">
          {conflicts.some(c => c.choice) && (
            <div>
              <strong>已裁决路径冲突</strong>
              <ul>
                {conflicts.filter(c => c.choice).map(c => (
                  <li key={c.conflictId}>
                    <code>{c.path}</code>（{c.members.map(m => '@' + m).join('、')}）→ <code>{c.choice}</code>
                  </li>
                ))}
              </ul>
            </div>
          )}
          {lessons.length > 0 && (
            <div>
              <strong>返工经验（Lessons · {lessons.length}）</strong>
              <ul>
                {lessons.slice(-5).map(item => (
                  <li key={item.lessonId}>
                    [{item.memberName === '*' ? '全员' : '@' + item.memberName}] {item.text}
                  </li>
                ))}
              </ul>
            </div>
          )}
        </section>
      )}

      {roomState === 'paused' && (room.hopCount ?? 0) > 0 && !openAsks.some(a => a.kind === 'budget') && (
        <section className="alert room2-hop-alert" role="status">
          <div className="row between">
            <div>
              <strong>防死循环自动暂停（连续交接已达 {room.hopCount} 轮）</strong>
              <p>成员间交接达到轮次上限，房间已安全暂停以等待人工核查。请审阅最新消息后继续或补充指令。</p>
            </div>
            <button
              type="button"
              className="primary"
              onClick={() => runLifecycleAction({ action: 'resume' }, '正在恢复小黑屋…')}
            >
              继续推进
            </button>
          </div>
        </section>
      )}

      {actionError && (
        <p className="alert" role="alert">
          {actionError.message}
        </p>
      )}

      <section className="room2-members-section" aria-label="动态成员状态">
        <div className="row between room2-section-head">
          <div className="row">
            <h2>协作团队</h2>
            <span className="count-badge">{aliveMembers.length} 在编</span>
            {killedMembers.length > 0 && (
              <button
                type="button"
                className="text-button"
                onClick={() => setShowKilled(v => !v)}
              >
                {showKilled ? `隐藏已移除 (${killedMembers.length})` : `显示已移除 (${killedMembers.length})`}
              </button>
            )}
          </div>
        </div>

        <div className="room2-members-grid">
          {visibleMembers.map(member => {
            const isKilled = member.state === 'killed';
            const isWorking = member.state === 'working';
            const isCoordinator = member.role === 'coordinator';
            const backendKey = member.backend || 'default';
            const modelName = cleanModel(member.model);
            return (
              <article
                key={member.name}
                className={
                  'room2-member-card' +
                  ` room2-backend-${backendKey}` +
                  (isWorking ? ' is-working' : '') +
                  (isKilled ? ' is-killed' : '')
                }
              >
                <div className="room2-member-top">
                  <div className="room2-member-id">
                    <span className={`room2-dot is-${member.state}`} aria-hidden="true" />
                    <strong>@{member.name}</strong>
                  </div>
                  <div className="row room2-member-badges">
                    <span className={'cap-chip' + (isCoordinator ? ' enabled' : '')}>
                      {ROLE_LABELS[member.role] ?? member.role}
                    </span>
                    <span className={`room2-state-pill is-${member.state}`}>
                      {MEMBER_STATE_LABELS[member.state] ?? member.state}
                    </span>
                  </div>
                </div>

                <div className="room2-member-meta">
                  <span className={`room2-backend-pill is-${backendKey}`}>
                    {BACKEND_LABELS[member.backend] ?? member.backend}
                  </span>
                  <span className="room2-member-model" title={modelName || '默认模型'}>
                    {modelName || '默认模型'}
                  </span>
                </div>

                {isWorking && (() => {
                  const live = liveActivities && Object.hasOwn(liveActivities, member.name)
                    ? liveActivities[member.name]
                    : member.activity;
                  return live?.label ? (
                    <div className="room2-member-activity" role="status">
                      <span className="room2-live-dot" aria-hidden="true" />
                      <span>{live.label}</span>
                    </div>
                  ) : null;
                })()}

                {(member.workspaceMode === 'worktree' || member.branch) && (
                  <div className="room2-branch-row" title={member.workspacePath || ''}>
                    <span className="room2-branch-pill">
                      {member.branch || 'worktree'}
                    </span>
                  </div>
                )}

                {!isKilled && roomState !== 'cancelled' && (
                  <div className="room2-member-actions">
                    <button
                      type="button"
                      onClick={() => insertMention(member.name)}
                    >
                      @Ta
                    </button>
                    {!isCoordinator && (
                      <button
                        type="button"
                        className="danger"
                        disabled={killingName === member.name}
                        onClick={() => killMember(member, false)}
                      >
                        {killingName === member.name ? '移除中…' : '移除'}
                      </button>
                    )}
                  </div>
                )}
              </article>
            );
          })}
        </div>
      </section>

      <section className="panel room2-board" aria-label="公开消息板">
        <header className="row between room2-board-head">
          <div className="row">
            <h2>公开协作板</h2>
            <span className="count-badge">{messages.length} 条</span>
            {syncing && <small className="subtle">同步中…</small>}
          </div>
          <div className="row">
            {hasNewBelow && (
              <button type="button" className="text-button" onClick={scrollToBottom}>
                ↓ 有新消息，回到底部
              </button>
            )}
            <button
              type="button"
              disabled={syncing}
              onClick={() => {
                setMsgError(null);
                setBoardEpoch(v => v + 1);
                refresh();
              }}
            >
              刷新消息
            </button>
          </div>
        </header>

        {msgError && <p className="alert" role="alert">读取消息失败：{msgError.message}</p>}

        <div
          ref={boardRef}
          className="room2-board-stream"
          onScroll={handleBoardScroll}
        >
          {messages.length === 0 ? (
            <p className="subtle room2-empty-board">尚无消息，协调员就位后会在此同步计划与交接。</p>
          ) : (
            messages.map(msg => {
              const rowKey = ledger.sendKey(msg) || sendKey(msg) || `seq-${msg.seq}`;
              const isPending = Boolean(msg.pending || msg.optimistic);
              const kind = msg.kind || 'chat';
              const senderMember = msg.senderKind === 'member' ? memberMap.get(msg.senderName) : null;
              const backendKey = senderMember?.backend || '';
              const agentBadge = formatAgentBadge(senderMember);
              const isSystemNotice = msg.senderKind === 'system' && kind === 'notice';
              const isSystemError = msg.senderKind === 'system' && isSystemFailureBody(msg.body);
              const kindLabel = messageKindLabel(kind, msg.senderKind);
              const senderLabel =
                msg.senderKind === 'user'
                  ? '我'
                  : msg.senderKind === 'system'
                    ? '系统'
                    : `@${msg.senderName}`;
              return (
                <article
                  key={rowKey}
                  data-send-key={rowKey}
                  data-pending={isPending ? 'true' : undefined}
                  className={[
                    'room2-msg',
                    `room2-msg-${kind}`,
                    `room2-sender-${msg.senderKind}`,
                    backendKey ? `room2-backend-${backendKey}` : '',
                    isSystemNotice ? 'is-system-notice' : '',
                    isSystemError ? 'is-system-error' : '',
                    isPending ? 'is-pending' : '',
                  ].filter(Boolean).join(' ')}
                >
                  <header className="room2-msg-head">
                    <div className="row room2-msg-who">
                      <span className="room2-msg-seq">{msg.seq != null ? `#${msg.seq}` : '发送中'}</span>
                      <span
                        className={`room2-msg-avatar is-${msg.senderKind}${backendKey ? ` is-${backendKey}` : ''}`}
                        aria-hidden="true"
                      />
                      <strong className="room2-msg-sender">{senderLabel}</strong>
                      {senderMember && agentBadge && (
                        <span
                          className={`room2-backend-pill is-${backendKey || 'default'}`}
                          title={`${BACKEND_LABELS[senderMember.backend] ?? senderMember.backend} · ${cleanModel(senderMember.model) || '默认模型'}`}
                        >
                          {agentBadge}
                        </span>
                      )}
                      {senderMember && (
                        <span className="cap-chip">{ROLE_LABELS[senderMember.role] ?? senderMember.role}</span>
                      )}
                      <span className={`room2-kind-chip is-${kind}${isSystemNotice ? ' is-system' : ''}`}>
                        {kindLabel}
                      </span>
                      {(msg.mentions ?? []).length > 0 && (
                        <span className="room2-mentions-group">
                          <span className="room2-mention-arrow" aria-hidden="true">→</span>
                          {msg.mentions.map(target => (
                            <span key={target} className="room2-mention-chip">@{target}</span>
                          ))}
                        </span>
                      )}
                    </div>
                    <time className="subtle room2-msg-time">{formatTime(msg.createdAt)}</time>
                  </header>
                  <div className="room2-msg-body">
                    <Markdown text={msg.body || ''} />
                  </div>
                </article>
              );
            })
          )}
        </div>

        {roomState !== 'cancelled' && (
          <form className="room2-composer" onSubmit={submitMessage}>
            <div className="room2-mention-bar" role="group" aria-label="快捷提及成员">
              <span className="subtle">快捷 @：</span>
              {mentionChips.map(name => {
                const target = memberMap.get(name);
                const hint = target ? formatAgentBadge(target) : '';
                return (
                  <button
                    key={name}
                    type="button"
                    className="room2-mention-btn"
                    title={hint || undefined}
                    disabled={sending || !!unconfirmedPost}
                    onClick={() => insertMention(name)}
                  >
                    @{name}
                  </button>
                );
              })}
            </div>

            {sendError && <p className="alert" role="alert">{sendError.message}</p>}
            {unconfirmedPost && (
              <div className="alert">
                <p>原消息发送结果尚未确认。可使用原请求键重试（服务端幂等去重）或放弃草稿。</p>
                <div className="row">
                  <button type="button" disabled={sending} onClick={() => submitMessage()}>
                    用原请求键重试
                  </button>
                  <button type="button" disabled={sending} onClick={discardUnconfirmed}>
                    放弃草稿
                  </button>
                </div>
              </div>
            )}

            <textarea
              ref={composerRef}
              rows={3}
              value={composerText}
              disabled={sending || !!unconfirmedPost}
              placeholder="输入公开板消息，使用 @成员名 指定唤醒（Cmd/Ctrl + Enter 发送）"
              onChange={e => setComposerText(e.target.value)}
              onKeyDown={e => {
                if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
                  e.preventDefault();
                  void submitMessage();
                }
              }}
            />

            <div className="room2-composer-foot">
              <div className="room2-composer-hints">
                <small className="subtle">不写 @ 时默认唤醒 @coordinator · Cmd/Ctrl + Enter 发送</small>
                {['paused', 'completed'].includes(roomState) && (
                  <small className="room2-resume-hint">
                    当前房间{roomState === 'paused' ? '已暂停' : '已完成'}，发送消息将自动恢复房间并唤醒对应成员。
                  </small>
                )}
                {sendStatus && (
                  <small role="status" className="room2-send-status">
                    已发布 #{sendStatus.seq}
                    {sendStatus.woken?.length ? ` · 已唤醒 ${sendStatus.woken.map(n => '@' + n).join(' ')}` : ''}
                    {sendStatus.queued?.length ? ` · 已排队 ${sendStatus.queued.map(n => '@' + n).join(' ')}` : ''}
                  </small>
                )}
              </div>
              <button
                type="submit"
                className="primary"
                disabled={sending || !!unconfirmedPost || !composerText.trim()}
              >
                {sending ? '发送中…' : '发送到公开板'}
              </button>
            </div>
          </form>
        )}
      </section>

      {completeDialog && (
        <Dialog title="标记小黑屋完成" close={() => setCompleteDialog(false)}>
          <p className="subtle">请确认或补充本次小黑屋交付总结，完成后将停止排队任务。</p>
          <label>
            交付总结
            <textarea
              rows={4}
              value={completeSummary}
              placeholder="例如：已完成功能开发与独立验收，相关变更已合入主分支。"
              onChange={e => setCompleteSummary(e.target.value)}
            />
          </label>
          <footer>
            <button type="button" onClick={() => setCompleteDialog(false)}>取消</button>
            <button
              type="button"
              className="primary"
              disabled={!completeSummary.trim()}
              onClick={() => {
                const summary = completeSummary.trim();
                setCompleteDialog(false);
                runLifecycleAction({ action: 'complete', summary }, '正在标记房间完成…');
              }}
            >
              确认完成
            </button>
          </footer>
        </Dialog>
      )}

      {cancelDialog && (
        <Dialog title="取消小黑屋任务" close={() => setCancelDialog(false)}>
          <p>确定要取消小黑屋 <strong>{roomTitle}</strong> 吗？</p>
          <p className="subtle">取消后正在执行的成员将被中断，历史消息与记录会继续保留。</p>
          <footer>
            <button type="button" onClick={() => setCancelDialog(false)}>暂不取消</button>
            <button
              type="button"
              className="danger"
              onClick={() => {
                setCancelDialog(false);
                runLifecycleAction({ action: 'cancel' }, '正在取消小黑屋…');
              }}
            >
              确认取消
            </button>
          </footer>
        </Dialog>
      )}

      {killTarget && (
        <Dialog title="工作区存在未合并改动" close={() => setKillTarget(null)} busy={killingName === killTarget.name}>
          <p className="alert">
            成员 <strong>@{killTarget.name}</strong> 的隔离工作区存在未提交或未合并改动，普通移除已中止。
          </p>
          {killTarget.message && <p className="subtle">{killTarget.message}</p>}
          <dl>
            {killTarget.branch && <><dt>分支</dt><dd><code>{killTarget.branch}</code></dd></>}
            {killTarget.workspacePath && <><dt>工作区路径</dt><dd><code>{killTarget.workspacePath}</code></dd></>}
          </dl>
          <p className="subtle">建议先请成员或协调员合入代码后再移除；如确定无需保留这些改动，可强制清理。</p>
          <footer>
            <button type="button" onClick={() => setKillTarget(null)}>取消</button>
            <button
              type="button"
              className="danger"
              disabled={killingName === killTarget.name}
              onClick={() => killMember(killTarget, true)}
            >
              {killingName === killTarget.name ? '强制移除中…' : '仍强制移除（丢弃 worktree 改动）'}
            </button>
          </footer>
        </Dialog>
      )}
    </div>
  );
}

import React, {useEffect, useMemo, useRef, useState} from 'react';
import {api, peekCache} from './api.mjs';
import {AgentAvailabilityWarning, AgentSelect} from './agent-select.jsx';
import {BugWatchPanel} from './bug-watch.jsx';
import {Dialog, Markdown} from './components.jsx';
import {
  buildCronFromVisual,
  describeCron,
  nextCronDates,
  parseCron,
  parseCronToVisual
} from './cron-helper.mjs';

const DEFAULT_AGENTS = [
  {id: 'codex', label: 'codex'},
  {id: 'claude', label: 'claude'},
  {id: 'pi', label: 'pi'},
  {id: 'agy', label: 'agy'}
];

const CRON_MODES = [
  {id: 'daily', label: '每天'},
  {id: 'weekdays', label: '工作日'},
  {id: 'weekly', label: '每周'},
  {id: 'monthly', label: '每月'},
  {id: 'interval', label: '间隔'},
  {id: 'custom', label: '自定义'}
];

const WEEKDAYS = [
  {value: 1, label: '周一'},
  {value: 2, label: '周二'},
  {value: 3, label: '周三'},
  {value: 4, label: '周四'},
  {value: 5, label: '周五'},
  {value: 6, label: '周六'},
  {value: 0, label: '周日'}
];

const TASK_RUN_STATE_LABELS = {
  completed: '成功',
  failed: '失败',
  running: '执行中',
  cancelled: '已取消',
  unknown: '待核实'
};

const EVOLUTION_STATE_LABELS = {
  queued: '排队中',
  discovering: '复盘分析中',
  executing: '实现中',
  verifying: '验证中',
  reviewing: '审查中',
  preparing: '构建准备中',
  install_pending: '待安装',
  installing: '安装中',
  installed: '已安装',
  held: '已暂挂',
  skipped: '已跳过',
  blocked: '已阻塞',
  failed: '失败',
  unknown: '待核实'
};

const EVOLUTION_KIND_LABELS = {
  god: 'Darwin 主系统',
  loopx: 'Loopx 工作流',
  flux: 'Flux 平台'
};

function getTaskRunStateLabel(state) {
  return TASK_RUN_STATE_LABELS[state] ?? state;
}

function getEvolutionStateLabel(state) {
  return EVOLUTION_STATE_LABELS[state] ?? state;
}

function getEvolutionKindLabel(kind) {
  return EVOLUTION_KIND_LABELS[kind] ?? kind;
}

function buildTaskSlug(name, suffix) {
  const ascii = String(name ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '');
  if (ascii.length >= 3) return ascii.slice(0, 64);
  if (ascii.length > 0) return `task-${ascii}-${suffix}`.slice(0, 64);
  return `task-${suffix}`.slice(0, 64);
}

const HOURS = Array.from({length: 24}, (_, i) => i);
const MINUTES = Array.from({length: 60}, (_, i) => i);
const MONTH_DAYS = Array.from({length: 31}, (_, i) => i + 1);

function pad2(n) {
  return String(n).padStart(2, '0');
}

function formatDateTime(value) {
  if (!value) return '—';
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? String(value) : date.toLocaleString('zh-CN');
}

function getTaskStatusMeta(task) {
  if (task.running) return {label: '执行中', tone: 'success'};
  if (task.blocked) return {label: '已阻塞', tone: 'attention'};
  if (task.definitionEnabled === false) return {label: '已停用', tone: 'neutral'};
  if (task.enabled) return {label: '已启用', tone: ''};
  return {label: '已暂停', tone: 'neutral'};
}

function resolveOptions(options) {
  return {
    projects: options?.projects ?? [],
    agents: options?.agents?.length ? options.agents : DEFAULT_AGENTS,
    defaults: {
      agent: options?.defaults?.agent ?? 'codex',
      missedPolicy: options?.defaults?.missedPolicy ?? 'skip',
      timeoutMinutes: options?.defaults?.timeoutMinutes ?? 30,
      piProvider: options?.defaults?.piProvider ?? null,
      piModel: options?.defaults?.piModel ?? null
    }
  };
}

function createInitialForm(task, options, defaultId = '') {
  const {projects, agents, defaults} = resolveOptions(options);
  const schedule = task?.schedule || '0 8 * * *';
  return {
    id: task?.id ?? defaultId,
    name: task?.name ?? '',
    description: task?.description ?? '',
    project: task?.project ?? projects[0] ?? '',
    agent: task?.agent ?? defaults.agent ?? agents[0]?.id ?? 'codex',
    enabled: task ? (task.definitionEnabled ?? task.enabled ?? true) : true,
    schedule,
    visual: parseCronToVisual(schedule),
    prompt: task?.prompt ?? '',
    timeoutMinutes: String(task?.timeoutMinutes ?? defaults.timeoutMinutes ?? 30),
    missedPolicy: task?.missedPolicy ?? defaults.missedPolicy ?? 'skip',
    piProvider: task?.piProvider ?? '',
    piModel: task?.piModel ?? ''
  };
}

function switchVisualMode(prevVisual, currentSchedule, nextMode) {
  const hour = Number.isInteger(prevVisual?.hour) ? prevVisual.hour : 8;
  const minute = Number.isInteger(prevVisual?.minute) ? prevVisual.minute : 0;
  switch (nextMode) {
    case 'daily':
      return {mode: 'daily', hour, minute};
    case 'weekdays':
      return {mode: 'weekdays', hour, minute};
    case 'weekly':
      return {mode: 'weekly', days: prevVisual?.days?.length ? prevVisual.days : [1], hour, minute};
    case 'monthly':
      return {mode: 'monthly', day: prevVisual?.day ?? 1, hour, minute};
    case 'interval':
      return {
        mode: 'interval',
        unit: prevVisual?.unit ?? 'minute',
        every: prevVisual?.every ?? 30,
        minute: prevVisual?.unit === 'hour' ? (prevVisual.minute ?? 0) : 0
      };
    case 'custom':
    default:
      return {mode: 'custom', expression: currentSchedule};
  }
}

function CronVisualBuilder({visual, schedule, onVisualChange, onCustomChange}) {
  const preview = useMemo(() => {
    try {
      parseCron(schedule);
      const upcoming = nextCronDates(schedule, 3);
      return {
        valid: true,
        description: describeCron(schedule),
        upcoming,
        error: null
      };
    } catch (e) {
      return {
        valid: false,
        description: '表达式无效',
        upcoming: [],
        error: e.message
      };
    }
  }, [schedule]);

  function selectMode(mode) {
    const nextVisual = switchVisualMode(visual, schedule, mode);
    onVisualChange(nextVisual);
  }

  function toggleWeekday(dayValue) {
    const current = Array.isArray(visual.days) ? visual.days : [1];
    const exists = current.includes(dayValue);
    if (exists && current.length === 1) return;
    const days = exists ? current.filter(d => d !== dayValue) : [...current, dayValue].sort((a, b) => a - b);
    onVisualChange({...visual, days});
  }

  const showTimePicker = ['daily', 'weekdays', 'weekly', 'monthly'].includes(visual.mode);

  return (
    <div className="cron-builder">
      <div className="cron-builder-head">
        <strong>执行排程</strong>
        <div className="segmented" role="group" aria-label="排程模式">
          {CRON_MODES.map(mode => (
            <button
              key={mode.id}
              type="button"
              aria-pressed={visual.mode === mode.id}
              onClick={() => selectMode(mode.id)}
            >
              {mode.label}
            </button>
          ))}
        </div>
      </div>

      <div className="cron-controls">
        {visual.mode === 'weekly' && (
          <div className="weekday-pills" role="group" aria-label="执行星期">
            {WEEKDAYS.map(day => (
              <button
                key={day.value}
                type="button"
                className="weekday-pill"
                aria-pressed={(visual.days ?? []).includes(day.value)}
                onClick={() => toggleWeekday(day.value)}
              >
                {day.label}
              </button>
            ))}
          </div>
        )}

        {visual.mode === 'monthly' && (
          <label className="cron-inline-field">
            <span>每月日期</span>
            <select
              name="cronDay"
              aria-label="每月日期"
              value={visual.day ?? 1}
              onChange={e => onVisualChange({...visual, day: Number(e.target.value)})}
            >
              {MONTH_DAYS.map(d => <option key={d} value={d}>{d} 日</option>)}
            </select>
          </label>
        )}

        {showTimePicker && (
          <div className="cron-time-row">
            <label className="cron-inline-field">
              <span>小时</span>
              <select
                name="cronHour"
                aria-label="小时"
                value={visual.hour ?? 8}
                onChange={e => onVisualChange({...visual, hour: Number(e.target.value)})}
              >
                {HOURS.map(h => <option key={h} value={h}>{pad2(h)}</option>)}
              </select>
            </label>
            <span className="cron-time-sep" aria-hidden="true">:</span>
            <label className="cron-inline-field">
              <span>分钟</span>
              <select
                name="cronMinute"
                aria-label="分钟"
                value={visual.minute ?? 0}
                onChange={e => onVisualChange({...visual, minute: Number(e.target.value)})}
              >
                {MINUTES.map(m => <option key={m} value={m}>{pad2(m)}</option>)}
              </select>
            </label>
          </div>
        )}

        {visual.mode === 'interval' && (
          <div className="cron-time-row">
            <label className="cron-inline-field">
              <span>每隔</span>
              <input
                type="number"
                name="cronIntervalEvery"
                aria-label="间隔数值"
                min={1}
                max={visual.unit === 'hour' ? 23 : 59}
                value={visual.every ?? 30}
                onChange={e => {
                  const max = visual.unit === 'hour' ? 23 : 59;
                  const val = Math.min(max, Math.max(1, Number(e.target.value) || 1));
                  onVisualChange({...visual, every: val});
                }}
              />
            </label>
            <label className="cron-inline-field">
              <span>单位</span>
              <select
                name="cronIntervalUnit"
                aria-label="间隔单位"
                value={visual.unit ?? 'minute'}
                onChange={e => {
                  const unit = e.target.value === 'hour' ? 'hour' : 'minute';
                  const max = unit === 'hour' ? 23 : 59;
                  const every = Math.min(max, Math.max(1, visual.every ?? (unit === 'hour' ? 2 : 30)));
                  onVisualChange({...visual, unit, every});
                }}
              >
                <option value="minute">分钟</option>
                <option value="hour">小时</option>
              </select>
            </label>
            {visual.unit === 'hour' && (
              <label className="cron-inline-field">
                <span>第几分钟</span>
                <select
                  name="cronIntervalMinute"
                  aria-label="第几分钟"
                  value={visual.minute ?? 0}
                  onChange={e => onVisualChange({...visual, minute: Number(e.target.value)})}
                >
                  {MINUTES.map(m => <option key={m} value={m}>{pad2(m)} 分</option>)}
                </select>
              </label>
            )}
          </div>
        )}

        {visual.mode === 'custom' && (
          <label className="cron-custom-field">
            <span>自定义 Cron 表达式（5 字段：分 时 日 月 周）</span>
            <input
              type="text"
              name="cronExpression"
              aria-label="自定义 Cron 表达式"
              value={visual.expression ?? ''}
              placeholder="例如 0 9 * * 1-5"
              onChange={e => onCustomChange(e.target.value)}
            />
          </label>
        )}
      </div>

      <div className={'cron-preview' + (preview.valid ? '' : ' is-invalid')}>
        <div className="row between">
          <span>
            <code>{schedule || '—'}</code>
            <span className="cron-preview-desc">{preview.description}</span>
          </span>
        </div>
        {preview.valid ? (
          preview.upcoming.length > 0 ? (
            <small className="cron-preview-runs">
              未来 3 次：{preview.upcoming.map(d => d.toLocaleString('zh-CN')).join(' · ')}
            </small>
          ) : (
            <small className="cron-preview-runs">未来 5 年内无匹配日期</small>
          )
        ) : (
          <small className="cron-preview-error" role="alert">{preview.error}</small>
        )}
      </div>
    </div>
  );
}

function TaskEditorDialog({mode, task, options, agentCapabilities, onSaved, onClose}) {
  const isEdit = mode === 'edit';
  const {projects, agents, defaults} = resolveOptions(options);
  const [autoSuffix] = useState(() => Date.now().toString(36));
  const [idTouched, setIdTouched] = useState(isEdit);
  const [form, setForm] = useState(() => createInitialForm(task, options, isEdit ? '' : buildTaskSlug('', autoSuffix)));
  const [saving, setSaving] = useState(false);
  const [formError, setFormError] = useState(null);
  const promptRef = useRef(null);

  const hasNonDefaultAdvanced = isEdit && (
    (task?.timeoutMinutes != null && task.timeoutMinutes !== defaults.timeoutMinutes) ||
    task?.missedPolicy === 'once' ||
    Boolean(task?.piProvider || task?.piModel)
  );

  const projectChoices = useMemo(() => {
    const list = [...projects];
    if (form.project && !list.includes(form.project)) list.unshift(form.project);
    return list;
  }, [projects, form.project]);

  const agentChoices = useMemo(() => {
    const list = [...agents];
    if (form.agent && !list.some(a => a.id === form.agent)) {
      list.unshift({id: form.agent, label: form.agent});
    }
    return list;
  }, [agents, form.agent]);

  const cronValid = useMemo(() => {
    try {
      parseCron(form.schedule);
      return true;
    } catch {
      return false;
    }
  }, [form.schedule]);

  function handleVisualChange(nextVisual) {
    const nextSchedule = buildCronFromVisual(nextVisual);
    setForm(prev => ({...prev, visual: nextVisual, schedule: nextSchedule}));
  }

  function handleCustomCronChange(expression) {
    setForm(prev => ({
      ...prev,
      visual: {mode: 'custom', expression},
      schedule: expression.trim()
    }));
  }

  function insertPromptToken(token) {
    const el = promptRef.current;
    const current = form.prompt;
    if (!el || typeof el.selectionStart !== 'number') {
      setForm(prev => ({...prev, prompt: current ? `${current}${current.endsWith('\n') ? '' : ' '}${token}` : token}));
      return;
    }
    const start = el.selectionStart;
    const end = el.selectionEnd ?? start;
    const next = current.slice(0, start) + token + current.slice(end);
    setForm(prev => ({...prev, prompt: next}));
    if (typeof requestAnimationFrame === 'function') {
      requestAnimationFrame(() => {
        if (!promptRef.current) return;
        promptRef.current.focus();
        const pos = start + token.length;
        promptRef.current.setSelectionRange?.(pos, pos);
      });
    }
  }

  async function handleSubmit(e) {
    e.preventDefault();
    setFormError(null);

    const id = form.id.trim() || buildTaskSlug(form.name, autoSuffix);
    if (!isEdit && !/^[\w-]{1,64}$/.test(id)) {
      setFormError('任务 ID 仅限 1-64 位字母、数字、下划线或横线');
      return;
    }
    const project = form.project.trim();
    if (!project) {
      setFormError('请填写或选择目标项目');
      return;
    }
    try {
      parseCron(form.schedule);
    } catch (err) {
      setFormError(err.message);
      return;
    }
    if (!form.prompt.trim()) {
      setFormError('请填写任务内容（Prompt）');
      return;
    }

    const name = form.name.trim();
    const description = form.description.trim();
    const timeoutVal = Math.min(360, Math.max(1, Math.floor(Number(form.timeoutMinutes) || defaults.timeoutMinutes || 30)));
    const piProvider = form.agent === 'pi' ? form.piProvider.trim() : '';
    const piModel = form.agent === 'pi' ? form.piModel.trim() : '';

    const taskPayload = {
      ...(name ? {name} : {}),
      ...(description ? {description} : {}),
      agent: form.agent,
      project,
      schedule: form.schedule.trim(),
      prompt: form.prompt,
      enabled: Boolean(form.enabled),
      timeoutMinutes: timeoutVal,
      missedPolicy: form.missedPolicy === 'once' ? 'once' : 'skip',
      ...(piProvider ? {piProvider} : {}),
      ...(piModel ? {piModel} : {})
    };

    const body = isEdit
      ? {action: 'update', id: task.id, task: taskPayload}
      : {action: 'create', task: {id, ...taskPayload}};

    setSaving(true);
    try {
      const result = await api('/automation/tasks/action', body);
      onSaved(result);
    } catch (err) {
      setFormError(err.message);
    } finally {
      setSaving(false);
    }
  }

  return (
    <Dialog title={isEdit ? `编辑定时任务：${task.id}` : '新建定时任务'} close={onClose} busy={saving}>
      <div className="task-editor-dialog">
        {formError && <p className="alert" role="alert">{formError}</p>}
        <form className="dialog-form" onSubmit={handleSubmit}>
          <div className="form-grid">
            <label>
              任务名称
              <input
                name="name"
                value={form.name}
                maxLength={120}
                placeholder="例如：每日需求巡检"
                onChange={e => {
                  const nextName = e.target.value;
                  setForm(prev => ({
                    ...prev,
                    name: nextName,
                    ...(!isEdit && !idTouched ? {id: buildTaskSlug(nextName, autoSuffix)} : {})
                  }));
                }}
              />
            </label>
            <label>
              目标项目
              {projectChoices.length > 0 ? (
                <select
                  name="project"
                  value={form.project}
                  required
                  onChange={e => setForm(prev => ({...prev, project: e.target.value}))}
                >
                  {projectChoices.map(p => <option key={p} value={p}>{p}</option>)}
                </select>
              ) : (
                <>
                  <input
                    name="project"
                    value={form.project}
                    required
                    placeholder="请输入项目 ID"
                    onChange={e => setForm(prev => ({...prev, project: e.target.value}))}
                  />
                  <small className="subtle">未获取到预设项目列表，请直接输入项目 ID。</small>
                </>
              )}
            </label>
            <label>
              执行 Agent
              <AgentSelect
                domain="automation"
                name="agent"
                value={form.agent}
                backends={agentCapabilities}
                fallbackOptions={agentChoices}
                onChange={next => setForm(prev => ({...prev, agent: next}))}
              />
            </label>
            <label>
              备注说明（可选）
              <input
                name="description"
                value={form.description}
                maxLength={500}
                placeholder="简短说明任务用途"
                onChange={e => setForm(prev => ({...prev, description: e.target.value}))}
              />
            </label>
            <label className="check task-enable-check">
              <input
                type="checkbox"
                name="enabled"
                checked={form.enabled}
                onChange={e => setForm(prev => ({...prev, enabled: e.target.checked}))}
              />
              <span>启用定时任务</span>
            </label>
          </div>

          <CronVisualBuilder
            visual={form.visual}
            schedule={form.schedule}
            onVisualChange={handleVisualChange}
            onCustomChange={handleCustomCronChange}
          />

          <div className="task-prompt-section">
            <div className="task-prompt-header">
              <label htmlFor="task-prompt-textarea">任务内容（Prompt）</label>
              <div className="row task-prompt-tokens">
                <button type="button" className="text-button" onClick={() => insertPromptToken('{{now}}')}>
                  + 当前时间 {'{{now}}'}
                </button>
                <button type="button" className="text-button" onClick={() => insertPromptToken('{{lastRunAt}}')}>
                  + 上次运行 {'{{lastRunAt}}'}
                </button>
              </div>
            </div>
            <textarea
              id="task-prompt-textarea"
              ref={promptRef}
              name="prompt"
              className="task-prompt-input"
              required
              maxLength={20000}
              value={form.prompt}
              placeholder="输入每次触发时发给 Agent 执行的完整指令，支持 {{now}}、{{lastRunAt}} 变量…"
              onChange={e => setForm(prev => ({...prev, prompt: e.target.value}))}
            />
          </div>

          <details className="task-advanced subtle-details" open={hasNonDefaultAdvanced}>
            <summary>高级设置</summary>
            <div className="form-grid">
              <label>
                任务 ID
                <input
                  name="id"
                  value={form.id}
                  required={!isEdit}
                  readOnly={isEdit}
                  disabled={isEdit}
                  pattern="^[\w-]{1,64}$"
                  placeholder="默认根据名称自动生成"
                  onChange={e => {
                    setIdTouched(true);
                    setForm(prev => ({...prev, id: e.target.value}));
                  }}
                />
                {!isEdit && <small className="subtle">默认根据名称自动生成，仅限字母、数字、下划线或横线</small>}
              </label>
              <label>
                超时时间（分钟）
                <input
                  type="number"
                  name="timeoutMinutes"
                  min={1}
                  max={360}
                  value={form.timeoutMinutes}
                  onChange={e => setForm(prev => ({...prev, timeoutMinutes: e.target.value}))}
                />
              </label>
              <label>
                错过排程策略
                <select
                  name="missedPolicy"
                  value={form.missedPolicy}
                  onChange={e => setForm(prev => ({...prev, missedPolicy: e.target.value}))}
                >
                  <option value="skip">跳过错过的排程</option>
                  <option value="once">重启后补跑最近一次</option>
                </select>
              </label>
              {form.agent === 'pi' && (
                <>
                  <label>
                    Pi 供应商覆盖
                    <input
                      name="piProvider"
                      value={form.piProvider}
                      placeholder={defaults.piProvider ? `留空使用全局默认（${defaults.piProvider}）` : '留空使用全局默认'}
                      onChange={e => setForm(prev => ({...prev, piProvider: e.target.value}))}
                    />
                  </label>
                  <label>
                    Pi 模型覆盖
                    <input
                      name="piModel"
                      value={form.piModel}
                      placeholder={defaults.piModel ? `留空使用全局默认（${defaults.piModel}）` : '留空使用全局默认'}
                      onChange={e => setForm(prev => ({...prev, piModel: e.target.value}))}
                    />
                  </label>
                </>
              )}
            </div>
          </details>

          <footer>
            <button type="button" onClick={onClose}>取消</button>
            <button type="submit" className="primary" disabled={saving || !cronValid}>
              {isEdit ? '保存修改' : '创建任务'}
            </button>
          </footer>
        </form>
      </div>
    </Dialog>
  );
}

function TaskDetailDialog({task, onClose, onEdit}) {
  const [detail, setDetail] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    let active = true;
    setLoading(true);
    setError(null);
    api('/automation/tasks/' + encodeURIComponent(task.id))
      .then(result => {
        if (!active) return;
        setDetail(result);
      })
      .catch(err => {
        if (!active) return;
        setError(err.message);
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => { active = false; };
  }, [task.id]);

  const info = detail?.task ?? task;
  const sourceKind = info.sourceKind ?? 'script';
  const modelLabel = info.piModel
    ? `${info.piProvider ? `${info.piProvider}/` : ''}${info.piModel}`
    : '全局默认';

  async function copySource() {
    if (!detail?.source) return;
    try {
      await navigator.clipboard?.writeText(detail.source);
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    } catch {
      setCopied(false);
    }
  }

  return (
    <Dialog title={`任务内容：${task.name || task.id}`} close={onClose}>
      <div className="task-detail-dialog">
        {loading && <p className="subtle" role="status">正在加载任务详情…</p>}
        {error && <p className="alert" role="alert">{error}</p>}
        {!loading && !error && detail && (
          <>
            <dl className="task-detail-grid">
              <div><dt>任务 ID</dt><dd><code>{info.id}</code></dd></div>
              <div><dt>任务类型</dt><dd>{sourceKind === 'json' ? '可视化任务' : '脚本任务'}</dd></div>
              <div><dt>源文件</dt><dd><code>{info.sourceFile || '—'}</code></dd></div>
              <div><dt>执行 Agent</dt><dd>{info.agent}</dd></div>
              <div><dt>目标项目</dt><dd>{info.project}</dd></div>
              <div><dt>执行排程</dt><dd>{describeCron(info.schedule)} · <code>{info.schedule}</code></dd></div>
              <div><dt>超时限制</dt><dd>{info.timeoutMinutes ?? 30} 分钟</dd></div>
              <div><dt>错过策略</dt><dd>{info.missedPolicy === 'once' ? '重启后补跑最近一次' : '跳过错过的排程'}</dd></div>
              <div><dt>模型配置</dt><dd>{modelLabel}</dd></div>
            </dl>

            {(info.mcpServers?.length > 0 || info.tools?.length > 0) && (
              <div className="task-detail-section">
                <h3>关联工具与 MCP</h3>
                <div className="chips">
                  {(info.mcpServers ?? []).map(name => <span className="cap-chip enabled" key={'mcp-' + name}>MCP: {name}</span>)}
                  {(info.tools ?? []).map(name => <span className="cap-chip" key={'tool-' + name}>{name}</span>)}
                </div>
              </div>
            )}

            <div className="task-detail-section">
              <div className="row between">
                <h3>{sourceKind === 'json' ? '任务 Prompt' : '任务源码'}</h3>
                {sourceKind === 'json' && info.editable && (
                  <button type="button" onClick={() => onEdit(info)}>去编辑</button>
                )}
                {sourceKind !== 'json' && detail.source && (
                  <button type="button" onClick={copySource}>{copied ? '已复制' : '复制源码'}</button>
                )}
              </div>
              {sourceKind !== 'json' && (
                <p className="subtle task-readonly-note">
                  脚本任务（.mjs）在界面中仅支持只读查看；敏感凭证已脱敏，如需修改请编辑源文件并重新加载
                </p>
              )}
              {detail.sourceTruncated && (
                <p className="subtle">源码内容较长，仅展示前段内容（已截断）。</p>
              )}
              <pre className="task-detail-pre">
                {sourceKind === 'json' ? (info.prompt ?? detail.source ?? '（无内容）') : (detail.source ?? '（无源码内容）')}
              </pre>
            </div>

            <div className="task-detail-section">
              <h3>后续计划执行时间</h3>
              {detail.upcomingRuns?.length > 0 ? (
                <ol className="task-upcoming-list">
                  {detail.upcomingRuns.map(iso => <li key={iso}>{formatDateTime(iso)}</li>)}
                </ol>
              ) : (
                <p className="subtle">暂无后续排程</p>
              )}
            </div>

            <div className="task-detail-section">
              <h3>最近运行与输出报告</h3>
              {detail.runs?.length > 0 ? (
                <div className="task-runs-list">
                  {detail.runs.map(run => (
                    <article className="task-run-item" key={run.id}>
                      <div className="row between">
                        <span><code>{run.id}</code> · {formatDateTime(run.startedAt)}</span>
                        <span className={'status ' + (run.state === 'failed' || run.state === 'unknown' ? 'attention' : run.state === 'completed' ? 'success' : 'neutral')}>
                          {getTaskRunStateLabel(run.state)}
                        </span>
                      </div>
                      {(run.model || run.endedAt) && (
                        <small className="subtle">
                          {run.model && `模型 ${run.model}`}
                          {run.model && run.endedAt && ' · '}
                          {run.endedAt && `结束于 ${formatDateTime(run.endedAt)}`}
                        </small>
                      )}
                      {run.error && <small className="task-error">{run.error}</small>}
                      {run.report && (
                        <details className="task-run-report">
                          <summary>查看运行报告</summary>
                          <Markdown text={run.report}/>
                        </details>
                      )}
                    </article>
                  ))}
                </div>
              ) : (
                <p className="subtle">暂无运行记录</p>
              )}
            </div>
          </>
        )}
        <footer>
          <button type="button" onClick={onClose}>关闭</button>
        </footer>
      </div>
    </Dialog>
  );
}

function DeleteTaskDialog({task, onDeleted, onClose}) {
  const [deleting, setDeleting] = useState(false);
  const [error, setError] = useState(null);

  async function confirmDelete() {
    setDeleting(true);
    setError(null);
    try {
      const result = await api('/automation/tasks/action', {action: 'delete', id: task.id});
      onDeleted(result);
    } catch (err) {
      setError(err.message);
    } finally {
      setDeleting(false);
    }
  }

  return (
    <Dialog title="删除定时任务" close={onClose} busy={deleting}>
      {error && <p className="alert" role="alert">{error}</p>}
      <p>
        确定要删除定时任务 <strong>{task.name || task.id}</strong>（<code>{task.id}</code>）吗？删除后将停止排程并移除任务配置文件，此操作不可撤销。
      </p>
      <footer>
        <button type="button" onClick={onClose}>取消</button>
        <button type="button" className="danger" disabled={deleting} onClick={confirmDelete}>确认删除</button>
      </footer>
    </Dialog>
  );
}

function TaskCard({task, defaults, agentCapabilities, busy, onAction, onView, onEdit, onDelete}) {
  const sourceKind = task.sourceKind ?? 'script';
  const editable = Boolean(task.editable);
  const defDisabled = task.definitionEnabled === false;
  const statusMeta = getTaskStatusMeta(task);
  const defaultTimeout = defaults?.timeoutMinutes ?? 30;
  const hasCustomTimeout = task.timeoutMinutes != null && task.timeoutMinutes !== defaultTimeout;

  return (
    <article className="item-row task-card">
      <div className="task-card-body">
        <div className="row task-card-head">
          <h3>{task.name || task.id}</h3>
          <span className={'status' + (statusMeta.tone ? ' ' + statusMeta.tone : '')}>{statusMeta.label}</span>
          <span className={'cap-chip' + (sourceKind === 'json' ? ' enabled' : '')}>
            {sourceKind === 'json' ? '可视化' : '脚本'}
          </span>
          <AgentAvailabilityWarning agentId={task.agent} domain="automation" backends={agentCapabilities} compact/>
        </div>

        <small className="task-meta">
          {task.agent} · {task.project} · {task.schedule} · {describeCron(task.schedule)}
        </small>

        {(hasCustomTimeout || task.piModel || task.missedPolicy === 'once') && (
          <div className="chips task-tags">
            {hasCustomTimeout && <span className="cap-chip">超时 {task.timeoutMinutes} 分钟</span>}
            {task.piModel && (
              <span className="cap-chip">
                模型 {task.piProvider ? `${task.piProvider}/` : ''}{task.piModel}
              </span>
            )}
            {task.missedPolicy === 'once' && <span className="cap-chip">错过补跑</span>}
          </div>
        )}

        {task.description && <p className="task-desc">{task.description}</p>}

        {task.prompt ? (
          <p className="task-desc task-report-preview" title={task.prompt}>
            {task.prompt.replace(/\s+/g, ' ').trim()}
          </p>
        ) : (
          sourceKind !== 'json' && (
            <p className="task-script-hint subtle">
              脚本任务 · {task.sourceFile || '*.mjs'}（点击「详情」只读查看源码与配置）
            </p>
          )
        )}

        <small>
          上次运行：{task.lastRunAt ? new Date(task.lastRunAt).toLocaleString('zh-CN') : '尚未运行'}
          {task.lastStatus && ` · ${getTaskRunStateLabel(task.lastStatus)}`}
        </small>
        <small>下次排程：{task.nextRunAt ? new Date(task.nextRunAt).toLocaleString('zh-CN') : '—'}</small>
        {task.lastError && <small className="task-error">{task.lastError}</small>}
        {task.failureReason && <small className="task-error">{task.failureReason}</small>}

        {task.history.length > 0 && (
          <details className="task-history">
            <summary>最近运行记录（{task.history.length}）</summary>
            {task.history.map(run => (
              <div className="task-history-row" key={run.id}>
                <small><code>{run.id}</code> · {new Date(run.startedAt).toLocaleString('zh-CN')} · {getTaskRunStateLabel(run.state)}</small>
                {run.reportPreview && <small className="task-report-preview">{run.reportPreview}</small>}
              </div>
            ))}
          </details>
        )}
      </div>

      <div className="row task-actions">
        <button type="button" onClick={() => onView(task)}>详情</button>
        {editable && <button type="button" disabled={!!busy} onClick={() => onEdit(task)}>编辑</button>}
        <button
          type="button"
          disabled={!!busy || task.running || task.blocked || defDisabled}
          onClick={() => onAction({action: 'run', id: task.id}, '立即执行')}
        >立即执行</button>
        <button
          type="button"
          disabled={!!busy || (!task.enabled && defDisabled)}
          onClick={() => onAction({action: task.enabled ? 'pause' : 'resume', id: task.id}, task.enabled ? '暂停' : '恢复')}
        >{task.enabled ? '暂停' : '恢复'}</button>
        {task.running && <button type="button" disabled={!!busy} onClick={() => onAction({action: 'stop', id: task.id}, '停止')}>停止</button>}
        {task.blocked && <button type="button" disabled={!!busy} onClick={() => onAction({action: 'recover', id: task.id}, '核实恢复')}>核实恢复</button>}
        {editable && (
          <button
            type="button"
            className="danger"
            disabled={!!busy || task.running || task.blocked}
            onClick={() => onDelete(task)}
          >删除</button>
        )}
      </div>
    </article>
  );
}

export function AutomationPage({refreshKey = 0} = {}) {
  const [tab, setTab] = useState('tasks');
  const [data, setData] = useState(() => peekCache('/automation/tasks') ?? null);
  const [busy, setBusy] = useState(null);
  const [feedback, setFeedback] = useState(null);
  const [editing, setEditing] = useState(false);
  const [taskEditor, setTaskEditor] = useState(null);
  const [detailTask, setDetailTask] = useState(null);
  const [deleteTarget, setDeleteTarget] = useState(null);
  const prevRefreshKey = useRef(refreshKey);

  async function update(body, label, {silent = false} = {}) {
    const path = '/automation/' + tab;
    if (!silent) setBusy(body ? `正在${label}…` : '正在读取自动化状态…');
    if (!silent) setFeedback(null);
    try {
      const result = await api(body ? path + '/action' : path, body);
      setData(result);
      if (body) {
        setFeedback({text: result.message});
        if (tab === 'evolution' && body.action === 'run') setEditing(false);
      } else if (label) setFeedback({text: label});
    } catch (e) {
      if (!silent) setFeedback({error: true, text: e.message});
    } finally {
      if (!silent) setBusy(null);
    }
  }

  useEffect(() => {
    if (tab === 'bug-watch') return;
    const cached = peekCache('/automation/' + tab);
    if (cached) setData(cached);
    void update(undefined, null, {silent: Boolean(cached)});
  }, [tab]);

  useEffect(() => {
    if (prevRefreshKey.current === refreshKey) return;
    prevRefreshKey.current = refreshKey;
    if (tab === 'bug-watch') return;
    void update(undefined, null, {silent: true});
  }, [refreshKey, tab]);

  function selectTab(next) {
    if (next === tab) return;
    setData(next === 'bug-watch' ? null : (peekCache('/automation/' + next) ?? null));
    setFeedback(null);
    setBusy(null);
    setTaskEditor(null);
    setDetailTask(null);
    setDeleteTarget(null);
    setEditing(false);
    setTab(next);
  }

  function startEvolution(e) {
    e.preventDefault();
    const {target, title, requirement} = e.currentTarget.elements;
    void update({action: 'run', target: target.value, title: title.value.trim(), requirement: requirement.value.trim()}, '发起改进');
  }

  function handleTaskSaved(result) {
    setData(result);
    setFeedback({text: result.message});
    setTaskEditor(null);
  }

  function handleTaskDeleted(result) {
    setData(result);
    setFeedback({text: result.message});
    setDeleteTarget(null);
  }

  const hasTaskDialogOpen = Boolean(taskEditor || detailTask || deleteTarget);
  const notice = busy ? <p className="subtle" role="status">{busy}</p> : feedback &&
    <p className={feedback.error ? 'alert' : 'subtle'} role={feedback.error ? 'alert' : 'status'}>{feedback.text}</p>;

  const showEvolution = tab === 'evolution' || data?.evolutionEnabled !== false;

  return <>
    <header className="page-head"><div><h1>自动化</h1><p>集中管理定时任务、缺陷哨兵与系统自进化。</p></div></header>
    <div className="segmented" role="group" aria-label="自动化视图">
      <button aria-pressed={tab === 'tasks'} disabled={!!busy} onClick={() => selectTab('tasks')}>定时任务</button>
      <button aria-pressed={tab === 'bug-watch'} disabled={!!busy} onClick={() => selectTab('bug-watch')}>缺陷哨兵</button>
      {showEvolution && <button aria-pressed={tab === 'evolution'} disabled={!!busy} onClick={() => selectTab('evolution')}>自进化</button>}
    </div>
    {tab !== 'bug-watch' && !editing && !hasTaskDialogOpen && notice}
    {tab === 'bug-watch' ? <BugWatchPanel refreshKey={refreshKey}/> : tab === 'tasks' ? <section aria-label="定时任务">
      <div className="toolbar">
        <button
          type="button"
          className="primary"
          disabled={!!busy || !data?.available}
          onClick={() => { setFeedback(null); setTaskEditor({mode: 'create', task: null}); }}
        >新建定时任务</button>
        <button disabled={!!busy} onClick={() => update(undefined, '已刷新。')}>刷新</button>
      </div>
      {data && (
        <details className="task-advanced subtle-details">
          <summary>脚本任务管理</summary>
          <div className="row between">
            {data.tasksDir && <small className="subtle">任务目录：<code>{data.tasksDir}</code></small>}
            <div className="row">
              <button type="button" disabled={!!busy || !data?.available} onClick={() => update({action: 'validate'}, '校验配置')}>校验配置</button>
              <button type="button" disabled={!!busy || !data?.available} onClick={() => update({action: 'reload'}, '重新加载')}>重新加载</button>
            </div>
          </div>
        </details>
      )}
      {data && <>
        {!data.available && <p className="subtle">定时任务调度器未启用</p>}
        {data.tasks.length === 0 ? (
          <div className="empty">
            <p>暂无定时任务。可点击「新建定时任务」可视化创建，或在「脚本任务管理」中加载已有脚本任务。</p>
            {data.available && (
              <button
                type="button"
                className="primary"
                disabled={!!busy}
                onClick={() => { setFeedback(null); setTaskEditor({mode: 'create', task: null}); }}
              >新建定时任务</button>
            )}
          </div>
        ) : (
          <div className="list-surface">
            {data.tasks.map(task => (
              <TaskCard
                key={task.id}
                task={task}
                defaults={data.options?.defaults}
                agentCapabilities={data.agentCapabilities}
                busy={busy}
                onAction={update}
                onView={t => setDetailTask(t)}
                onEdit={t => { setFeedback(null); setTaskEditor({mode: 'edit', task: t}); }}
                onDelete={t => { setFeedback(null); setDeleteTarget(t); }}
              />
            ))}
          </div>
        )}
      </>}
      {taskEditor && (
        <TaskEditorDialog
          mode={taskEditor.mode}
          task={taskEditor.task}
          options={data?.options}
          agentCapabilities={data?.agentCapabilities}
          onSaved={handleTaskSaved}
          onClose={() => setTaskEditor(null)}
        />
      )}
      {detailTask && (
        <TaskDetailDialog
          task={detailTask}
          onClose={() => setDetailTask(null)}
          onEdit={info => {
            setDetailTask(null);
            setTaskEditor({mode: 'edit', task: info});
          }}
        />
      )}
      {deleteTarget && (
        <DeleteTaskDialog
          task={deleteTarget}
          onDeleted={handleTaskDeleted}
          onClose={() => setDeleteTarget(null)}
        />
      )}
    </section> : <section aria-label="自进化">
      <div className="panel">
        {data && <>
          <div className="row"><h2>排程状态</h2><span className={'status ' + (data.enabled && !data.paused ? 'success' : 'neutral')}>{!data.enabled ? '未启用' : data.paused ? '已暂停' : '已启用'}</span></div>
          <p>{data.summary}</p>
          <p className="subtle">执行 Agent · {data.executor ?? '未配置'}　审查 Agent · {data.reviewer ?? '未配置'}</p>
          <div className="chips" aria-label="自进化目标">{data.targets.map(target => <span className="cap-chip" key={target.name}>{getEvolutionKindLabel(target.name)}</span>)}</div>
          {!data.enabled && <p className="subtle">自进化当前未启用，请联系管理员在系统配置中开启后使用。</p>}
        </>}
        <div className="toolbar">
          <button disabled={!!busy || !data?.enabled} onClick={() => update({action: data.paused ? 'resume' : 'pause'}, data.paused ? '恢复排程' : '暂停排程')}>{data?.paused ? '恢复排程' : '暂停排程'}</button>
          <button className="primary" disabled={!!busy || !data?.enabled || data.targets.length === 0} onClick={() => { setFeedback(null); setEditing(true); }}>手动发起改进</button>
          <button disabled={!!busy} onClick={() => update(undefined, '已刷新。')}>刷新</button>
        </div>
      </div>
      {data && (data.records.length ? <div className="list-surface" aria-label="自进化记录">{data.records.map(record => <article className="item-row" key={record.id}>
        <div>
          <div className="row"><h3>{record.title || (record.kind ? getEvolutionKindLabel(record.kind) : '复盘')}</h3><span className="status">{getEvolutionStateLabel(record.state)}</span></div>
          <small><code title={record.id}>{record.id.slice(0, 8)}</code>{record.kind && ` · ${getEvolutionKindLabel(record.kind)}`}{record.project && ` · ${record.project}`}{record.commit && <> · <code title={record.commit}>{record.commit.slice(0, 8)}</code></>}</small>
          {record.error && <small>{record.error}</small>}
        </div>
        <div className="row">
          {record.state === 'unknown' && <>
            <button disabled={!!busy} onClick={() => update({action: 'recover', id: record.id}, '核实恢复')}>核实恢复</button>
            {record.kind === 'god' && record.hasRequest && !record.maintenanceReleased && <button disabled={!!busy} onClick={() => update({action: 'release', id: record.id}, '解除维护锁定')}>解除维护锁定</button>}
          </>}
          {['blocked', 'failed'].includes(record.state) && record.type === 'candidate' && <button disabled={!!busy} onClick={() => update({action: 'retry', id: record.id}, '重试')}>重试</button>}
        </div>
      </article>)}</div> : <div className="empty"><p>暂无自进化记录。</p></div>)}
      {editing && <Dialog title="发起自进化改进" close={() => setEditing(false)} busy={!!busy}>
        {notice}
        <form className="dialog-form" onSubmit={startEvolution}>
          <div className="form-grid">
            <label>目标<select name="target">{data.targets.map(target => <option key={target.name} value={target.name}>{getEvolutionKindLabel(target.name)}</option>)}</select></label>
            <label>标题（可选）<input name="title" maxLength={120}/></label>
          </div>
          <label>改进要求<textarea name="requirement" required maxLength={4000}/></label>
          <footer><button className="primary" disabled={!!busy}>发起改进</button></footer>
        </form>
      </Dialog>}
    </section>}
  </>;
}

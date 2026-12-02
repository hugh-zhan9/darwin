const FIELD_SPECS = [
  {name: '分钟', min: 0, max: 59},
  {name: '小时', min: 0, max: 23},
  {name: '日期', min: 1, max: 31},
  {name: '月份', min: 1, max: 12},
  {name: '星期', min: 0, max: 7}
];

const WEEKDAY_LABELS = ['日', '一', '二', '三', '四', '五', '六'];
const WEEKDAY_DISPLAY_ORDER = [1, 2, 3, 4, 5, 6, 0];

function pad2(value) {
  return String(value).padStart(2, '0');
}

function parseIntStrict(text) {
  if (!/^\d+$/.test(text)) return null;
  return Number(text);
}

function parseField(raw, spec, normalize) {
  if (!raw) throw new Error(`${spec.name}字段不能为空`);
  const parts = raw.split(',');
  const values = new Set();

  for (const part of parts) {
    if (!part) throw new Error(`${spec.name}字段格式无效：${raw}`);
    if (part === '*') {
      for (let i = spec.min; i <= spec.max; i++) values.add(normalize(i));
      continue;
    }

    const slashParts = part.split('/');
    if (slashParts.length > 2) throw new Error(`${spec.name}字段格式无效：${part}`);
    const [base, stepStr] = slashParts;
    let step = 1;
    if (stepStr !== undefined) {
      step = parseIntStrict(stepStr);
      if (step === null || step < 1) {
        throw new Error(`${spec.name}字段步长无效（必须为正整数）：${part}`);
      }
    }

    if (base === '*') {
      for (let i = spec.min; i <= spec.max; i += step) values.add(normalize(i));
      continue;
    }

    const rangeParts = base.split('-');
    if (rangeParts.length === 1) {
      if (stepStr !== undefined) {
        throw new Error(`${spec.name}字段格式无效（不支持单值步长）：${part}`);
      }
      const num = parseIntStrict(base);
      if (num === null || num < spec.min || num > spec.max) {
        throw new Error(`${spec.name}字段超出范围（允许 ${spec.min}-${spec.max}）：${part}`);
      }
      values.add(normalize(num));
      continue;
    }

    if (rangeParts.length === 2) {
      const start = parseIntStrict(rangeParts[0]);
      const end = parseIntStrict(rangeParts[1]);
      if (start === null || end === null || start < spec.min || end > spec.max || start > end) {
        throw new Error(`${spec.name}字段范围无效（允许 ${spec.min}-${spec.max}）：${part}`);
      }
      for (let i = start; i <= end; i += step) values.add(normalize(i));
      continue;
    }

    throw new Error(`${spec.name}字段格式无效：${part}`);
  }

  return values;
}

export function parseCron(expression) {
  if (typeof expression !== 'string' || !expression.trim()) {
    throw new Error('Cron 表达式不能为空');
  }
  const fields = expression.trim().split(/\s+/);
  if (fields.length !== 5) {
    throw new Error(`Cron 表达式必须包含 5 个字段（分 时 日 月 周），当前为 ${fields.length} 个`);
  }

  const minutes = parseField(fields[0], FIELD_SPECS[0], v => v);
  const hours = parseField(fields[1], FIELD_SPECS[1], v => v);
  const days = parseField(fields[2], FIELD_SPECS[2], v => v);
  const months = parseField(fields[3], FIELD_SPECS[3], v => v);
  const weekdays = parseField(fields[4], FIELD_SPECS[4], v => (v === 7 ? 0 : v));

  return {
    expression: fields.join(' '),
    fields,
    minutes,
    hours,
    days,
    months,
    weekdays,
    dayWildcard: fields[2] === '*',
    weekdayWildcard: fields[4] === '*'
  };
}

export function nextCronDates(expression, count = 5, after = new Date()) {
  const parsed = parseCron(expression);
  const limit = Math.max(0, Math.floor(Number(count) || 0));
  if (limit === 0) return [];

  const start = after instanceof Date ? new Date(after.getTime()) : new Date(after);
  if (Number.isNaN(start.getTime())) throw new Error('起始时间无效');

  start.setSeconds(0, 0);
  start.setMinutes(start.getMinutes() + 1);

  const cursor = new Date(start.getTime());
  const maxYear = start.getFullYear() + 5;
  const results = [];

  while (cursor.getFullYear() <= maxYear && results.length < limit) {
    if (!parsed.months.has(cursor.getMonth() + 1)) {
      cursor.setMonth(cursor.getMonth() + 1, 1);
      cursor.setHours(0, 0, 0, 0);
      continue;
    }

    const dayMatch = parsed.days.has(cursor.getDate());
    const dowMatch = parsed.weekdays.has(cursor.getDay());
    const matchesDay = parsed.dayWildcard && parsed.weekdayWildcard
      ? true
      : parsed.dayWildcard
        ? dowMatch
        : parsed.weekdayWildcard
          ? dayMatch
          : (dayMatch || dowMatch);

    if (!matchesDay) {
      cursor.setDate(cursor.getDate() + 1);
      cursor.setHours(0, 0, 0, 0);
      continue;
    }

    if (!parsed.hours.has(cursor.getHours())) {
      cursor.setHours(cursor.getHours() + 1, 0, 0, 0);
      continue;
    }

    if (!parsed.minutes.has(cursor.getMinutes())) {
      cursor.setMinutes(cursor.getMinutes() + 1, 0, 0);
      continue;
    }

    results.push(new Date(cursor.getTime()));
    cursor.setMinutes(cursor.getMinutes() + 1, 0, 0);
  }

  return results;
}

export function parseCronToVisual(expression) {
  let parsed;
  try {
    parsed = parseCron(expression);
  } catch {
    return {mode: 'custom', expression: typeof expression === 'string' ? expression.trim() : ''};
  }

  const [minF, hourF, dayF, monthF, dowF] = parsed.fields;
  const minVal = parseIntStrict(minF);
  const hourVal = parseIntStrict(hourF);
  const dayVal = parseIntStrict(dayF);

  if (minVal !== null && hourVal !== null && dayF === '*' && monthF === '*' && dowF === '*') {
    return {mode: 'daily', hour: hourVal, minute: minVal};
  }

  if (minVal !== null && hourVal !== null && dayF === '*' && monthF === '*' && dowF === '1-5') {
    return {mode: 'weekdays', hour: hourVal, minute: minVal};
  }

  if (minVal !== null && hourVal !== null && dayF === '*' && monthF === '*' && /^\d+(,\d+)*$/.test(dowF)) {
    const days = [...new Set(dowF.split(',').map(part => {
      const n = Number(part);
      return n === 7 ? 0 : n;
    }))].sort((a, b) => a - b);
    return {mode: 'weekly', days, hour: hourVal, minute: minVal};
  }

  if (minVal !== null && hourVal !== null && dayVal !== null && monthF === '*' && dowF === '*') {
    return {mode: 'monthly', day: dayVal, hour: hourVal, minute: minVal};
  }

  const minIntervalMatch = /^\*\/(\d+)$/.exec(minF);
  if (minIntervalMatch && hourF === '*' && dayF === '*' && monthF === '*' && dowF === '*') {
    return {mode: 'interval', unit: 'minute', every: Number(minIntervalMatch[1]), minute: 0};
  }

  const hourIntervalMatch = /^\*\/(\d+)$/.exec(hourF);
  if (minVal !== null && hourIntervalMatch && dayF === '*' && monthF === '*' && dowF === '*') {
    return {mode: 'interval', unit: 'hour', every: Number(hourIntervalMatch[1]), minute: minVal};
  }

  return {mode: 'custom', expression: parsed.expression};
}

export function buildCronFromVisual(state) {
  if (!state || typeof state !== 'object') return '0 8 * * *';
  const minute = Math.min(59, Math.max(0, Math.floor(Number(state.minute ?? 0) || 0)));
  const hour = Math.min(23, Math.max(0, Math.floor(Number(state.hour ?? 8) || 0)));

  switch (state.mode) {
    case 'daily':
      return `${minute} ${hour} * * *`;
    case 'weekdays':
      return `${minute} ${hour} * * 1-5`;
    case 'weekly': {
      const rawDays = Array.isArray(state.days) ? state.days : [];
      const days = [...new Set(rawDays.map(d => (Number(d) === 7 ? 0 : Number(d))).filter(d => Number.isInteger(d) && d >= 0 && d <= 6))].sort((a, b) => a - b);
      if (days.length === 0) throw new Error('请至少选择一个执行日');
      return `${minute} ${hour} * * ${days.join(',')}`;
    }
    case 'monthly': {
      const day = Math.min(31, Math.max(1, Math.floor(Number(state.day ?? 1) || 1)));
      return `${minute} ${hour} ${day} * *`;
    }
    case 'interval': {
      const unit = state.unit === 'hour' ? 'hour' : 'minute';
      const maxEvery = unit === 'hour' ? 23 : 59;
      const every = Math.min(maxEvery, Math.max(1, Math.floor(Number(state.every ?? 1) || 1)));
      return unit === 'hour' ? `${minute} */${every} * * *` : `*/${every} * * * *`;
    }
    case 'custom':
    default:
      return String(state.expression ?? '').trim();
  }
}

export function describeCron(expression) {
  let parsed;
  try {
    parsed = parseCron(expression);
  } catch {
    return '表达式无效';
  }

  const visual = parseCronToVisual(parsed.expression);
  switch (visual.mode) {
    case 'daily':
      return `每天 ${pad2(visual.hour)}:${pad2(visual.minute)}`;
    case 'weekdays':
      return `工作日（周一至周五）${pad2(visual.hour)}:${pad2(visual.minute)}`;
    case 'weekly': {
      const ordered = WEEKDAY_DISPLAY_ORDER.filter(d => visual.days.includes(d));
      const names = ordered.map(d => WEEKDAY_LABELS[d]);
      return `每周${names.join('、')} ${pad2(visual.hour)}:${pad2(visual.minute)}`;
    }
    case 'monthly':
      return `每月 ${visual.day} 日 ${pad2(visual.hour)}:${pad2(visual.minute)}`;
    case 'interval':
      return visual.unit === 'hour'
        ? `每 ${visual.every} 小时（第 ${pad2(visual.minute)} 分）`
        : `每 ${visual.every} 分钟`;
    case 'custom':
    default:
      return `自定义 Cron：${parsed.expression}`;
  }
}

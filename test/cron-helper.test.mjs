import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildCronFromVisual,
  describeCron,
  nextCronDates,
  parseCron,
  parseCronToVisual
} from '../packages/god-ui/cron-helper.mjs';

test('parseCron parses standard 5-field expressions including ranges, lists, steps, and Sunday=7', () => {
  const daily = parseCron('0 8 * * *');
  assert.equal(daily.expression, '0 8 * * *');
  assert.deepEqual([...daily.minutes], [0]);
  assert.deepEqual([...daily.hours], [8]);
  assert.equal(daily.dayWildcard, true);
  assert.equal(daily.weekdayWildcard, true);

  const complex = parseCron('5-15/5 9,18 1-3 1,6 7');
  assert.deepEqual([...complex.minutes], [5, 10, 15]);
  assert.deepEqual([...complex.hours], [9, 18]);
  assert.deepEqual([...complex.days], [1, 2, 3]);
  assert.deepEqual([...complex.months], [1, 6]);
  assert.deepEqual([...complex.weekdays], [0]);

  const interval = parseCron('*/15 * * * *');
  assert.deepEqual([...interval.minutes], [0, 15, 30, 45]);
});

test('parseCron rejects invalid expressions with clear Chinese reasons', () => {
  assert.throws(() => parseCron(''), /不能为空/);
  assert.throws(() => parseCron('0 8 * *'), /必须包含 5 个字段/);
  assert.throws(() => parseCron('60 8 * * *'), /分钟字段超出范围/);
  assert.throws(() => parseCron('0 24 * * *'), /小时字段超出范围/);
  assert.throws(() => parseCron('0 8 0 * *'), /日期字段超出范围/);
  assert.throws(() => parseCron('0 8 * 13 *'), /月份字段超出范围/);
  assert.throws(() => parseCron('0 8 * * 8'), /星期字段超出范围/);
  assert.throws(() => parseCron('*/0 * * * *'), /步长无效/);
  assert.throws(() => parseCron('10-5 * * * *'), /范围无效/);
  assert.throws(() => parseCron('abc * * * *'), /分钟字段/);
});

test('nextCronDates computes upcoming execution times across daily, weekdays, weekly, monthly, and intervals', () => {
  // 2026-11-27 is Friday
  const fridayMorning = new Date(2026, 10, 27, 8, 30, 0, 0);
  const weekdayRuns = nextCronDates('30 9 * * 1-5', 3, fridayMorning);
  assert.equal(weekdayRuns.length, 3);
  assert.deepEqual(
    weekdayRuns.map(d => [d.getFullYear(), d.getMonth() + 1, d.getDate(), d.getHours(), d.getMinutes()]),
    [
      [2026, 11, 27, 9, 30], // Friday
      [2026, 11, 30, 9, 30], // Monday (skips Sat/Sun)
      [2026, 12, 1, 9, 30]   // Tuesday
    ]
  );

  const intervalRuns = nextCronDates('*/30 * * * *', 3, new Date(2026, 10, 27, 10, 15, 0, 0));
  assert.deepEqual(
    intervalRuns.map(d => [d.getHours(), d.getMinutes()]),
    [[10, 30], [11, 0], [11, 30]]
  );

  const sundayRuns = nextCronDates('0 8 * * 7', 2, fridayMorning);
  assert.deepEqual(
    sundayRuns.map(d => [d.getDate(), d.getDay(), d.getHours()]),
    [[29, 0, 8], [6, 0, 8]]
  );

  const monthEndRuns = nextCronDates('0 10 31 * *', 2, new Date(2026, 11, 1, 0, 0, 0, 0));
  assert.deepEqual(
    monthEndRuns.map(d => [d.getFullYear(), d.getMonth() + 1, d.getDate()]),
    [[2026, 12, 31], [2027, 1, 31]]
  );

  assert.deepEqual(nextCronDates('0 0 30 2 *', 3, fridayMorning), []);
  assert.deepEqual(nextCronDates('0 8 * * *', 0, fridayMorning), []);
});

test('parseCronToVisual and buildCronFromVisual round-trip all supported modes', () => {
  const cases = [
    ['0 8 * * *', {mode: 'daily', hour: 8, minute: 0}],
    ['30 9 * * 1-5', {mode: 'weekdays', hour: 9, minute: 30}],
    ['0 18 * * 1,3,5', {mode: 'weekly', days: [1, 3, 5], hour: 18, minute: 0}],
    ['0 10 1 * *', {mode: 'monthly', day: 1, hour: 10, minute: 0}],
    ['*/30 * * * *', {mode: 'interval', unit: 'minute', every: 30, minute: 0}],
    ['15 */2 * * *', {mode: 'interval', unit: 'hour', every: 2, minute: 15}],
    ['0 9 1-15 * 1-5', {mode: 'custom', expression: '0 9 1-15 * 1-5'}]
  ];

  for (const [cron, expectedVisual] of cases) {
    const visual = parseCronToVisual(cron);
    assert.deepEqual(visual, expectedVisual);
    assert.equal(buildCronFromVisual(visual), cron);
  }

  assert.deepEqual(parseCronToVisual('0 8 * * 7'), {mode: 'weekly', days: [0], hour: 8, minute: 0});
  assert.deepEqual(parseCronToVisual('bad cron'), {mode: 'custom', expression: 'bad cron'});
  assert.throws(() => buildCronFromVisual({mode: 'weekly', days: [], hour: 8, minute: 0}), /至少选择/);
});

test('describeCron formats Chinese schedule summaries accurately', () => {
  assert.equal(describeCron('0 8 * * *'), '每天 08:00');
  assert.equal(describeCron('30 9 * * 1-5'), '工作日（周一至周五）09:30');
  assert.equal(describeCron('0 18 * * 1,3,5'), '每周一、三、五 18:00');
  assert.equal(describeCron('0 10 1 * *'), '每月 1 日 10:00');
  assert.equal(describeCron('*/30 * * * *'), '每 30 分钟');
  assert.equal(describeCron('0 */2 * * *'), '每 2 小时（第 00 分）');
  assert.equal(describeCron('0 9 1-15 * 1-5'), '自定义 Cron：0 9 1-15 * 1-5');
  assert.equal(describeCron('invalid'), '表达式无效');
});

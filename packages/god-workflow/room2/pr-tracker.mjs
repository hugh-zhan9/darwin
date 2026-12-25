import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { promisify } from 'node:util';
import { requireValue } from '../../god-core/errors.mjs';
import { safeError } from '../../../src/diagnostics.mjs';

const execFileAsync = promisify(execFile);

export const DEFAULT_MAX_CI_RETRIES = 3;
export const PR_PHASES = Object.freeze(['review', 'merging', 'settled', 'ci_failed']);

const GH_PR_FIELDS = [
  'number',
  'url',
  'title',
  'state',
  'isDraft',
  'headRefName',
  'baseRefName',
  'headRefOid',
  'mergeable',
  'reviewDecision',
  'autoMergeRequest',
  'statusCheckRollup'
].join(',');

const PR_URL_RE = /https?:\/\/[^\s)>\]"'`]+\/[^\s/]+\/[^\s/]+\/pull\/(\d+)(?:\/[^\s)>\]"'`]*)?/gi;
const PR_NUM_RE = /(?:^|[\s([{"'，。！？：；、])(?:PR|pull request)\s*#(\d+)\b/gi;

const PENDING_STATUSES = new Set(['QUEUED', 'IN_PROGRESS', 'WAITING', 'PENDING', 'REQUESTED', 'EXPECTED']);
const FAILED_CONCLUSIONS = new Set(['FAILURE', 'TIMED_OUT', 'ACTION_REQUIRED', 'STARTUP_FAILURE', 'STALE', 'ERROR']);
const PASSED_CONCLUSIONS = new Set(['SUCCESS', 'NEUTRAL', 'SKIPPED']);

function canonicalPrUrl(rawUrl) {
  try {
    const u = new URL(rawUrl);
    const match = /^(\/[^/]+\/[^/]+\/pull\/\d+)/.exec(u.pathname);
    if (!match) return null;
    return `${u.origin}${match[1]}`;
  } catch {
    return null;
  }
}

/**
 * Extracts PR references (URLs and explicit `PR #N` mentions) from room2 messages
 * and worktree member branches. Earlier member mentions take ownership (matching
 * Lead semantics: a PR named by multiple threads belongs to the first opener).
 */
export function extractPrRefsFromMessages(messages = [], members = []) {
  const byUrl = new Map();
  const byNumber = new Map();
  const memberSet = new Set(members.filter(m => m.state !== 'killed').map(m => m.name));
  const sorted = [...messages].sort((a, b) => (a.seq ?? 0) - (b.seq ?? 0));

  const record = ({ url = null, number, ownerMember = null, seq = null }) => {
    if (!Number.isSafeInteger(number) || number <= 0) return;
    const cleanUrl = url ? canonicalPrUrl(url) : null;
    const existing = (cleanUrl && byUrl.get(cleanUrl)) || byNumber.get(number);
    if (existing) {
      if (!existing.url && cleanUrl) {
        existing.url = cleanUrl;
        byUrl.set(cleanUrl, existing);
      }
      if (!existing.ownerMember && ownerMember && memberSet.has(ownerMember)) {
        existing.ownerMember = ownerMember;
      }
      return;
    }
    const entry = {
      url: cleanUrl,
      number,
      ownerMember: ownerMember && memberSet.has(ownerMember) ? ownerMember : null,
      seq
    };
    byNumber.set(number, entry);
    if (cleanUrl) byUrl.set(cleanUrl, entry);
  };

  for (const msg of sorted) {
    const body = typeof msg?.body === 'string' ? msg.body : '';
    if (!body) continue;
    const sender = msg.senderKind === 'member' ? msg.senderName : null;

    PR_URL_RE.lastIndex = 0;
    let match;
    while ((match = PR_URL_RE.exec(body)) !== null) {
      record({ url: match[0], number: Number(match[1]), ownerMember: sender, seq: msg.seq ?? null });
    }

    PR_NUM_RE.lastIndex = 0;
    while ((match = PR_NUM_RE.exec(body)) !== null) {
      record({ number: Number(match[1]), ownerMember: sender, seq: msg.seq ?? null });
    }
  }

  return [...byNumber.values()];
}

/**
 * Pure check-rollup normalizer. Computes overall status, whether all checks
 * have finished, failed check summaries, and a deterministic `runKey` so
 * CI auto-retry never loops or re-sends when no new run has occurred.
 */
export function summarizePrChecks(statusCheckRollup, headRefOid = '') {
  const items = Array.isArray(statusCheckRollup) ? statusCheckRollup : [];
  let passed = 0;
  let failed = 0;
  let pending = 0;
  const failedChecks = [];

  for (const raw of items) {
    if (!raw || typeof raw !== 'object') continue;
    const name = String(raw.name ?? raw.context ?? raw.workflowName ?? 'check').trim() || 'check';
    const status = typeof raw.status === 'string' ? raw.status.toUpperCase() : '';
    const conclusion = typeof raw.conclusion === 'string' ? raw.conclusion.toUpperCase() : '';
    const state = typeof raw.state === 'string' ? raw.state.toUpperCase() : '';
    const url = typeof raw.detailsUrl === 'string'
      ? raw.detailsUrl
      : typeof raw.targetUrl === 'string'
        ? raw.targetUrl
        : null;
    const id = raw.databaseId ?? raw.id ?? raw.runId ?? null;

    const isPending = (status && status !== 'COMPLETED' && PENDING_STATUSES.has(status))
      || (!status && state && PENDING_STATUSES.has(state))
      || (status && status !== 'COMPLETED' && !conclusion);

    if (isPending) {
      pending += 1;
      continue;
    }

    const effective = conclusion || state;
    if (FAILED_CONCLUSIONS.has(effective)) {
      failed += 1;
      failedChecks.push({
        name: name.slice(0, 160),
        conclusion: effective,
        ...(url ? { url: url.slice(0, 500) } : {}),
        ...(id != null ? { id: String(id) } : {})
      });
    } else if (PASSED_CONCLUSIONS.has(effective)) {
      passed += 1;
    } else if (effective) {
      // Unknown terminal check state treated conservatively as pending only if explicitly non-terminal;
      // otherwise leave counted in total without falsely flagging failure.
      passed += 1;
    }
  }

  const total = passed + failed + pending;
  const allFinished = pending === 0;
  let status = null;
  if (total > 0) {
    if (pending > 0) status = 'pending';
    else if (failed > 0) status = 'failure';
    else status = 'success';
  }

  let runKey = null;
  if (status === 'failure' && allFinished && failedChecks.length > 0) {
    const fingerprint = {
      head: typeof headRefOid === 'string' ? headRefOid : '',
      failed: failedChecks
        .map(c => [c.id ?? '', c.name, c.conclusion, c.url ?? ''])
        .sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)))
    };
    runKey = createHash('sha256').update(JSON.stringify(fingerprint)).digest('hex').slice(0, 16);
  }

  return {
    status,
    allFinished,
    total,
    passed,
    failed,
    pending,
    failedChecks: failedChecks.slice(0, 20),
    runKey
  };
}

/**
 * Pure PR phase classifier matching Lead semantics:
 * - MERGED / CLOSED -> 'settled'
 * - Draft PR -> null (no phase)
 * - OPEN + finished failing checks -> 'ci_failed'
 * - OPEN + auto-merge enabled -> 'merging'
 * - OPEN otherwise -> 'review'
 */
export function computePrPhase(pr, { checks, commitsInDefaultBranch = false } = {}) {
  if (!pr) return commitsInDefaultBranch ? 'settled' : null;
  const state = String(pr.state ?? '').toUpperCase();
  if (state === 'MERGED' || state === 'CLOSED') return 'settled';
  if (pr.isDraft === true || pr.draft === true) return null;
  if (state !== 'OPEN') return null;
  const effectiveChecks = checks ?? summarizePrChecks(pr.statusCheckRollup, pr.headRefOid);
  if (effectiveChecks.allFinished && effectiveChecks.status === 'failure') return 'ci_failed';
  if (pr.autoMergeRequest || pr.autoMerge === true) return 'merging';
  return 'review';
}

export function computePrimaryPrPhase(prs = []) {
  if (!Array.isArray(prs) || !prs.length) return null;
  const phases = new Set(prs.map(p => p?.phase).filter(Boolean));
  if (phases.has('ci_failed')) return 'ci_failed';
  if (phases.has('merging')) return 'merging';
  if (phases.has('review')) return 'review';
  if (phases.has('settled')) return 'settled';
  return null;
}

export function formatCiFailureMessage({ pr, checks, retryCount, maxCiRetries, ownerMember }) {
  const header = `@${ownerMember} PR #${pr.number} CI 检查失败（自动修复重试 ${retryCount}/${maxCiRetries}）`;
  const lines = [
    header,
    pr.url ? `链接：${pr.url}` : null,
    pr.branch ? `分支：\`${pr.branch}\`${pr.headOid ? ` (${pr.headOid.slice(0, 8)})` : ''}` : null,
    '失败检查项：',
    ...(checks.failedChecks.length
      ? checks.failedChecks.map(c => `- \`${c.name}\` (${c.conclusion})${c.url ? ` — ${c.url}` : ''}`)
      : ['- 未返回具体检查项名称，请查看 PR Checks 日志']),
    '请定位根因、修复并提交推送后重新验证；若无法自动修复请说明原因并通知 @coordinator。'
  ].filter(Boolean);
  return lines.join('\n');
}

/**
 * Default read-only `gh` CLI executor. Stores zero tokens in Darwin — relies
 * solely on the user's ambient `gh` CLI auth and only permits `pr view` / `pr list`.
 */
export async function defaultGhCli(args, { cwd, timeoutMs = 15000 } = {}) {
  requireValue(
    Array.isArray(args) && args.length >= 2 && args[0] === 'pr' && ['view', 'list'].includes(args[1]),
    'invalid_gh_command',
    'PR 追踪仅允许只读的 gh pr view / gh pr list 命令。',
    400
  );
  const { stdout } = await execFileAsync('gh', args, {
    cwd,
    encoding: 'utf8',
    timeout: timeoutMs,
    maxBuffer: 2 * 1024 * 1024,
    env: { ...process.env, GH_PROMPT_DISABLED: '1', NO_COLOR: '1' }
  });
  return stdout.trim() ? JSON.parse(stdout) : null;
}

function normalizePrPayload(raw, { ownerMember = null, now = Date.now() } = {}) {
  if (!raw || typeof raw !== 'object') return null;
  const number = Number(raw.number);
  if (!Number.isSafeInteger(number) || number <= 0) return null;
  const url = typeof raw.url === 'string' ? canonicalPrUrl(raw.url) ?? raw.url : null;
  const state = String(raw.state ?? 'OPEN').toUpperCase();
  const draft = Boolean(raw.isDraft ?? raw.draft);
  const branch = typeof raw.headRefName === 'string' ? raw.headRefName : typeof raw.branch === 'string' ? raw.branch : null;
  const base = typeof raw.baseRefName === 'string' ? raw.baseRefName : typeof raw.base === 'string' ? raw.base : null;
  const headOid = typeof raw.headRefOid === 'string' ? raw.headRefOid : typeof raw.headOid === 'string' ? raw.headOid : null;
  const autoMerge = Boolean(raw.autoMergeRequest ?? raw.autoMerge);
  const checks = summarizePrChecks(raw.statusCheckRollup, headOid ?? '');
  const phase = computePrPhase({ state, isDraft: draft, autoMerge }, { checks });

  return {
    number,
    url,
    title: typeof raw.title === 'string' ? raw.title.slice(0, 300) : `PR #${number}`,
    state,
    draft,
    branch,
    base,
    headOid,
    mergeable: typeof raw.mergeable === 'string' ? raw.mergeable : null,
    review: typeof raw.reviewDecision === 'string' && raw.reviewDecision ? raw.reviewDecision : null,
    autoMerge,
    checks,
    phase,
    ownerMember,
    updatedAt: now
  };
}

function prKeyOf(pr) {
  return pr.url || `#${pr.number}`;
}

export class Room2PrTracker {
  constructor({ gh = defaultGhCli, maxCiRetries = DEFAULT_MAX_CI_RETRIES, now = Date.now } = {}) {
    this.gh = gh;
    this.maxCiRetries = maxCiRetries;
    this.now = now;
  }

  /**
   * Queries read-only PR status via injectable `gh` CLI for PRs extracted from
   * room2 messages and non-killed member worktree branches.
   */
  async inspectRoomPrs({ room, members = [], messages = [], existingState = null }) {
    const cwd = room.repoRoots?.[0] ?? room.directory;
    const refs = extractPrRefsFromMessages(messages, members);
    const prevByKey = new Map((existingState?.prs ?? []).map(p => [prKeyOf(p), p]));
    const prevByNum = new Map((existingState?.prs ?? []).map(p => [p.number, p]));
    const inspected = new Map();
    const errors = [];

    const resolveOwner = (rawPr, refOwner) => {
      const branch = rawPr?.headRefName ?? rawPr?.branch ?? null;
      if (branch) {
        const branchOwner = members.find(m => m.state !== 'killed' && m.branch === branch);
        if (branchOwner) return branchOwner.name;
      }
      if (refOwner && members.some(m => m.name === refOwner && m.state !== 'killed')) return refOwner;
      return refOwner ?? null;
    };

    // 1. Query PRs explicitly named in room2 messages.
    for (const ref of refs) {
      const prev = (ref.url && prevByKey.get(ref.url)) || prevByNum.get(ref.number);
      if (prev && prev.state === 'MERGED') {
        inspected.set(prKeyOf(prev), prev);
        continue;
      }
      const target = ref.url ?? String(ref.number);
      try {
        const raw = await this.gh(['pr', 'view', target, '--json', GH_PR_FIELDS], { cwd });
        const normalized = normalizePrPayload(raw, { ownerMember: resolveOwner(raw, ref.ownerMember ?? prev?.ownerMember), now: this.now() });
        if (normalized) inspected.set(prKeyOf(normalized), normalized);
      } catch (error) {
        errors.push(`pr view ${target}: ${safeError(error)}`);
        if (prev) inspected.set(prKeyOf(prev), prev);
      }
    }

    // 2. Discover PRs by member worktree branch (or coordinator non-default branch).
    const seenBranches = new Set([...inspected.values()].map(p => p.branch).filter(Boolean));
    for (const member of members) {
      if (member.state === 'killed' || !member.branch || seenBranches.has(member.branch)) continue;
      if (['main', 'master', 'develop'].includes(member.branch)) continue;
      seenBranches.add(member.branch);
      try {
        const list = await this.gh(['pr', 'list', '--head', member.branch, '--state', 'all', '--limit', '5', '--json', GH_PR_FIELDS], { cwd });
        if (Array.isArray(list)) {
          for (const raw of list) {
            const normalized = normalizePrPayload(raw, { ownerMember: resolveOwner(raw, member.name), now: this.now() });
            if (normalized && !inspected.has(prKeyOf(normalized))) {
              inspected.set(prKeyOf(normalized), normalized);
            }
          }
        }
      } catch (error) {
        errors.push(`pr list ${member.branch}: ${safeError(error)}`);
      }
    }

    return {
      prs: [...inspected.values()],
      refs,
      lastError: errors.length ? errors.join('; ').slice(0, 1000) : null
    };
  }

  /**
   * Pure CI auto-retry planner:
   * - Routes failed check summaries back to the owning worker up to `maxCiRetries` (default 3).
   * - Deduplicates by `runKey` so polling the same failed run never loops or re-sends.
   * - Once retries are exhausted (or no living owner worker exists), plans a versioned
   *   user Ask so `ci_failed` surfaces in the inbox as "needs you".
   */
  planCiRecovery({ room, members = [], inspectedPrs = [], existingState = null, openAsks = [], maxCiRetries } = {}) {
    const limit = Number.isSafeInteger(maxCiRetries) && maxCiRetries >= 0 ? maxCiRetries : this.maxCiRetries;
    const prevByKey = new Map((existingState?.prs ?? []).map(p => [prKeyOf(p), p]));
    const prevByNum = new Map((existingState?.prs ?? []).map(p => [p.number, p]));
    const aliveMembers = new Map(members.filter(m => m.state !== 'killed').map(m => [m.name, m]));

    const nextPrs = [];
    const retryDispatches = [];
    const exhaustedAsks = [];

    for (const pr of inspectedPrs) {
      const key = prKeyOf(pr);
      const prev = prevByKey.get(key) ?? prevByNum.get(pr.number) ?? null;
      const prMaxRetries = Number.isSafeInteger(prev?.maxCiRetries) ? Math.max(prev.maxCiRetries, limit) : limit;
      let ciRetries = prev?.ciRetries ?? 0;
      let lastRetriedRunKey = prev?.lastRetriedRunKey ?? null;
      let lastRetrySeq = prev?.lastRetrySeq ?? null;
      let askId = prev?.askId ?? null;
      let askRunKey = prev?.askRunKey ?? null;

      // Resolve owning member (prefer worktree branch match, then attributed owner).
      const branchOwner = pr.branch ? members.find(m => m.state !== 'killed' && m.branch === pr.branch) : null;
      const ownerObj = branchOwner ?? (pr.ownerMember ? aliveMembers.get(pr.ownerMember) : null) ?? null;
      const ownerMember = ownerObj?.name ?? pr.ownerMember ?? prev?.ownerMember ?? null;

      // Clear stale ask pointer if the PR is no longer failing CI or the ask is no longer open.
      if (pr.phase !== 'ci_failed' || (askId && !openAsks.some(a => a.askId === askId && a.status === 'open'))) {
        askId = null;
      }

      if (pr.phase === 'ci_failed' && pr.checks?.allFinished && pr.checks?.runKey) {
        const runKey = pr.checks.runKey;
        const alreadyRetriedThisRun = lastRetriedRunKey === runKey;

        if (!alreadyRetriedThisRun) {
          if (room?.state === 'active' && ownerObj && ciRetries < prMaxRetries) {
            ciRetries += 1;
            lastRetriedRunKey = runKey;
            retryDispatches.push({
              prKey: key,
              prNumber: pr.number,
              prUrl: pr.url,
              ownerMember: ownerObj.name,
              retryCount: ciRetries,
              maxCiRetries: prMaxRetries,
              runKey,
              message: formatCiFailureMessage({
                pr,
                checks: pr.checks,
                retryCount: ciRetries,
                maxCiRetries: prMaxRetries,
                ownerMember: ownerObj.name
              })
            });
          } else {
            const hasOpenPrAsk = openAsks.some(
              a => a.status === 'open' && a.meta?.prCiFailure === true && (a.meta.prUrl === pr.url || a.meta.prNumber === pr.number)
            );
            if (!hasOpenPrAsk && askRunKey !== runKey) {
              const failedList = pr.checks.failedChecks.length
                ? pr.checks.failedChecks.map(c => `- ${c.name} (${c.conclusion})${c.url ? ` ${c.url}` : ''}`).join('\n')
                : '- 检查失败（无明细）';
              const reason = !ownerObj
                ? `PR #${pr.number} CI 检查失败，且负责成员已不存在，需要人工介入。`
                : `PR #${pr.number} CI 连续失败，已达到自动修复重试上限（${ciRetries}/${prMaxRetries}），需要你决定下一步。`;
              exhaustedAsks.push({
                prKey: key,
                prNumber: pr.number,
                prUrl: pr.url,
                ownerMember: ownerMember ?? 'coordinator',
                ciRetries,
                maxCiRetries: prMaxRetries,
                runKey,
                title: `PR #${pr.number} CI 失败待处理`,
                detail: [reason, pr.url ? `PR：${pr.url}` : null, '失败检查：', failedList].filter(Boolean).join('\n'),
                options: [
                  { id: 'retry', label: '再重试一次', description: '追加 1 次自动修复重试额度并唤醒负责成员。' },
                  { id: 'takeover', label: '我来手动处理', description: '暂停自动 CI 重试，由人工接管修复。' },
                  { id: 'ignore', label: '忽略本次 CI 失败', description: '确认已知晓当前失败 run，不再重复提醒。' }
                ]
              });
              askRunKey = runKey;
            }
          }
        }
      }

      nextPrs.push({
        ...pr,
        ownerMember,
        ciRetries,
        maxCiRetries: prMaxRetries,
        lastRetriedRunKey,
        lastRetrySeq,
        askId,
        askRunKey
      });
    }

    const primaryPhase = computePrimaryPrPhase(nextPrs);
    const hasOpenAskForPr = p => openAsks.some(
      a => a.status === 'open' && a.meta?.prCiFailure === true && (a.meta.prUrl === p.url || a.meta.prNumber === p.number)
    );
    const needsUser = nextPrs.some(
      p => p.phase === 'ci_failed' && (
        Boolean(p.askId)
        || hasOpenAskForPr(p)
        || exhaustedAsks.some(a => a.prKey === prKeyOf(p))
      )
    );

    return {
      nextState: {
        syncedAt: this.now(),
        maxCiRetries: limit,
        prs: nextPrs,
        primaryPhase,
        phase: primaryPhase,
        needsUser,
        lastError: null
      },
      retryDispatches,
      exhaustedAsks
    };
  }
}

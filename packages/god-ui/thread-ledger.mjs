/**
 * Thread state ledger — real-time reconciliation invariants for Darwin workbench
 * deliveries and room2 message streams.
 *
 * Enforces:
 * 1. Stable per-message send identity (`sendKey`): optimistic placeholders and
 *    their server-confirmed rows share one React key without remount/flicker.
 * 2. Recency-fenced snapshot reconciliation (`reconcileMessages`): a snapshot
 *    may only remove a message with proof — explicit tombstone OR `requestedAt`
 *    captured BEFORE the fetch started is strictly after `lastLiveWrite(key)`.
 *    Everything else is merge-only.
 * 3. Metadata-only patches (`applyMetadataPatch`) never touch `messages`.
 * 4. Broadcast semantics guard (`isTurnTransition`): explicit `reason === 'reset'`
 *    resync events never fire turn-completion side effects.
 * 5. VanishGuard (`checkVanishGuard`): catches accidental drops of live messages
 *    without tombstone or authoritative proof, self-heals in place, and invokes
 *    `onVanishGuard(violation)`.
 * 6. Delivery/Room snapshot fence (`reconcileDeliverySnapshot`): prevents older
 *    in-flight responses (lower delivery/room revision, lower `lastSeq`, or
 *    older `requestedAt`) from reverting newer state or wiping live messages.
 */

const DEFAULT_MAX_ENTRIES = 1000;
const DEFAULT_VANISH_GUARD_WINDOW_MS = 10 * 60 * 1000;
const ROOM2_TAIL_WINDOW_LIMIT = 100;

const RESET_REASONS = new Set(['reset', 'resync', 'sync', 'snapshot', 'reconnect']);
const ACTIVE_STATES = new Set(['running', 'queued', 'active', 'working', 'verifying', 'generating']);
const SETTLED_STATES = new Set(['completed', 'waiting', 'needs_decision', 'blocked', 'paused', 'idle', 'stopped', 'cancelled', 'failed']);

function nonEmptyString(value) {
  return typeof value === 'string' && value.length > 0 ? value : '';
}

function canonicalId(item) {
  if (!item || typeof item !== 'object') return '';
  if (item.id === null || item.id === undefined || item.id === '') return '';
  return String(item.id);
}

/**
 * Stable send identity for list row keys and optimistic->server swaps.
 * Prefers `requestKey` / `optimisticId` (top-level or under `metadata`),
 * falling back to canonical `id` or `seq:${seq}`.
 */
export function sendKey(item) {
  if (!item || typeof item !== 'object') return '';
  const reqKey = nonEmptyString(item.requestKey) || nonEmptyString(item.metadata?.requestKey);
  if (reqKey) return reqKey;
  const optId = nonEmptyString(item.optimisticId) || nonEmptyString(item.metadata?.optimisticId);
  if (optId) return optId;
  const id = canonicalId(item);
  if (id) return id;
  if (item.seq !== null && item.seq !== undefined) return `seq:${item.seq}`;
  return '';
}

export function isOptimisticMessage(item) {
  if (!item || typeof item !== 'object') return false;
  if (item.optimistic === true || item.pending === true) return true;
  if (item.optimistic === false && item.pending === false) return false;
  return typeof item.id === 'string' && item.id.startsWith('optimistic-');
}

/**
 * Broadcast semantics guard: explicit `reason === 'reset'` (or resync/reset
 * event types) never trigger turn-completion side effects. Bare
 * `generating: false` without a prior generating state or explicit completion
 * reason is likewise blocked.
 */
export function isTurnTransition(event) {
  if (!event || typeof event !== 'object') return false;
  if (event.type === 'reset' || event.event === 'reset') return false;
  if (typeof event.reason === 'string' && RESET_REASONS.has(event.reason)) return false;
  if (event.resync === true) return false;

  if (typeof event.generating === 'boolean' || typeof event.isGenerating === 'boolean') {
    const nextGen = typeof event.generating === 'boolean' ? event.generating : event.isGenerating;
    const prevGen = typeof event.prevGenerating === 'boolean' ? event.prevGenerating : event.wasGenerating;
    if (nextGen === true) return false;
    if (prevGen === true) return true;
    return event.reason === 'completed' || event.reason === 'turn_complete' || event.reason === 'finished';
  }

  if (event.prevState !== undefined || event.nextState !== undefined) {
    if (event.prevState === event.nextState) return false;
    if (typeof event.prevState === 'string' && typeof event.nextState === 'string') {
      return ACTIVE_STATES.has(event.prevState) && SETTLED_STATES.has(event.nextState);
    }
    return false;
  }

  if (event.reason === 'completed' || event.reason === 'turn_complete' || event.reason === 'finished' || event.reason === 'change') {
    return true;
  }
  if (event.type === 'change' || event.type === 'turn_complete' || event.type === 'completed') {
    return true;
  }
  return false;
}

function setBounded(map, key, value, maxEntries) {
  if (!key) return;
  if (map.has(key)) map.delete(key);
  map.set(key, value);
  if (map.size <= maxEntries) return;
  const excess = map.size - maxEntries;
  let removed = 0;
  for (const k of map.keys()) {
    map.delete(k);
    if (++removed >= excess) break;
  }
}

function extractEntityId(obj) {
  if (!obj || typeof obj !== 'object') return null;
  if (nonEmptyString(obj.id)) return obj.id;
  if (nonEmptyString(obj.roomId)) return obj.roomId;
  if (nonEmptyString(obj.room?.roomId)) return obj.room.roomId;
  return null;
}

function extractScopeKey(obj, explicitScope) {
  if (nonEmptyString(explicitScope)) return explicitScope;
  const id = extractEntityId(obj);
  if (!id) return null;
  const isRoomOnly = !nonEmptyString(obj?.id) && nonEmptyString(obj?.roomId);
  return `${isRoomOnly ? 'room' : 'delivery'}:${id}`;
}

function preserveSendIdentity(target, source) {
  if (!target || !source) return target;
  const srcReq = nonEmptyString(source.requestKey) || nonEmptyString(source.metadata?.requestKey);
  const srcOpt = nonEmptyString(source.optimisticId) || nonEmptyString(source.metadata?.optimisticId) ||
    (typeof source.id === 'string' && source.id.startsWith('optimistic-') ? source.id : '');
  const hasReq = Boolean(nonEmptyString(target.requestKey) || nonEmptyString(target.metadata?.requestKey));
  const hasOpt = Boolean(nonEmptyString(target.optimisticId) || nonEmptyString(target.metadata?.optimisticId));
  if ((!srcReq || hasReq) && (!srcOpt || hasOpt)) return target;
  return {
    ...target,
    ...(srcReq && !hasReq ? { requestKey: srcReq } : {}),
    ...(srcOpt && !hasOpt ? { optimisticId: srcOpt } : {}),
  };
}

function hasNumericSeq(item) {
  return typeof item?.seq === 'number' && Number.isFinite(item.seq);
}

function insertHeldMessage(list, message, prevList, prevIndex, keyOf) {
  const targetKey = keyOf(message);
  if (targetKey && list.some(m => keyOf(m) === targetKey)) return list;

  // Prefer placing before the first message that followed it in prevList and is present in list.
  if (Array.isArray(prevList) && prevIndex >= 0) {
    for (let i = prevIndex + 1; i < prevList.length; i += 1) {
      const after = prevList[i];
      const afterKey = keyOf(after);
      const afterId = canonicalId(after);
      const at = list.findIndex(m => {
        const mk = keyOf(m);
        if (afterKey && mk === afterKey) return true;
        if (afterId && canonicalId(m) === afterId) return true;
        return false;
      });
      if (at >= 0) {
        return [...list.slice(0, at), message, ...list.slice(at)];
      }
    }
  }

  // If numeric seq is present on both the held message and list rows, keep seq order.
  if (hasNumericSeq(message)) {
    const seqAt = list.findIndex(m => hasNumericSeq(m) && m.seq > message.seq);
    if (seqAt >= 0) {
      return [...list.slice(0, seqAt), message, ...list.slice(seqAt)];
    }
  }

  return [...list, message];
}

function sortBySeqPreservingUnsequenced(list) {
  const sequenced = [];
  const unsequenced = [];
  for (let i = 0; i < list.length; i += 1) {
    const item = list[i];
    if (hasNumericSeq(item)) sequenced.push({ item, index: i });
    else unsequenced.push({ item, index: i });
  }
  if (!sequenced.length) return list;
  sequenced.sort((a, b) => a.item.seq - b.item.seq || a.index - b.index);
  if (!unsequenced.length) return sequenced.map(entry => entry.item);
  // Keep unsequenced (optimistic pending) rows at the tail in their original relative order.
  return [...sequenced.map(entry => entry.item), ...unsequenced.map(entry => entry.item)];
}

/**
 * Pure metadata patch helper: never touches `prev.messages` when updating an
 * existing entity.
 */
export function applyMetadataPatch(prev, patch) {
  if (!patch || typeof patch !== 'object') return prev;
  if (!prev || typeof prev !== 'object') return { ...patch };
  const prevId = extractEntityId(prev);
  const patchId = extractEntityId(patch);
  if (prevId && patchId && prevId !== patchId) return { ...patch };

  const { messages: _ignoredMessages, ...metaPatch } = patch;
  const next = { ...prev, ...metaPatch };
  if (prev.room && patch.room && typeof prev.room === 'object' && typeof patch.room === 'object') {
    const { messages: _ignoredRoomMessages, ...roomMeta } = patch.room;
    next.room = { ...prev.room, ...roomMeta };
    if (Object.hasOwn(prev.room, 'messages')) next.room.messages = prev.room.messages;
  }
  if (Object.hasOwn(prev, 'messages')) next.messages = prev.messages;
  return next;
}

/**
 * Create an isolated ThreadLedger instance for a delivery/room or test suite.
 */
export function createThreadLedger({
  maxEntries = DEFAULT_MAX_ENTRIES,
  vanishGuardWindowMs = DEFAULT_VANISH_GUARD_WINDOW_MS,
  onVanishGuard = null,
  now = () => Date.now(),
} = {}) {
  const limit = Number.isInteger(maxEntries) && maxEntries > 0 ? maxEntries : DEFAULT_MAX_ENTRIES;
  const liveWrites = new Map();
  const liveWriteWallClock = new Map();
  const tombstones = new Map();
  const pathDropped = new Map();
  const entryEvents = new Map();
  const latchedKeys = new Map();
  const idToSendKey = new Map();
  const sendKeyToId = new Map();
  const lastAppliedRequestAt = new Map();
  const snapshotRequestTimes = new WeakMap();

  function rememberSnapshotRequestedAt(target, requestedAt) {
    if (!target || typeof target !== 'object') return;
    if (typeof requestedAt !== 'number' || !Number.isFinite(requestedAt)) return;
    snapshotRequestTimes.set(target, requestedAt);
    if (Array.isArray(target.messages)) snapshotRequestTimes.set(target.messages, requestedAt);
  }

  function getSnapshotRequestedAt(target) {
    if (!target || typeof target !== 'object') return undefined;
    return snapshotRequestTimes.get(target);
  }

  function resolveSendKey(item) {
    if (typeof item === 'string') return idToSendKey.get(item) ?? item;
    if (typeof item === 'number') return String(item);
    if (!item || typeof item !== 'object') return '';
    const reqKey = nonEmptyString(item.requestKey) || nonEmptyString(item.metadata?.requestKey);
    if (reqKey) return reqKey;
    const optId = nonEmptyString(item.optimisticId) || nonEmptyString(item.metadata?.optimisticId);
    if (optId) return optId;
    const id = canonicalId(item);
    if (id) return idToSendKey.get(id) ?? id;
    if (item.seq !== null && item.seq !== undefined) return `seq:${item.seq}`;
    return '';
  }

  function keysFor(keyOrItem) {
    const keys = new Set();
    if (typeof keyOrItem === 'string' && keyOrItem) {
      keys.add(keyOrItem);
      const aliasedSend = idToSendKey.get(keyOrItem);
      if (aliasedSend) keys.add(aliasedSend);
      const aliasedId = sendKeyToId.get(keyOrItem);
      if (aliasedId) keys.add(aliasedId);
      return [...keys];
    }
    if (typeof keyOrItem === 'number') {
      keys.add(String(keyOrItem));
      return [...keys];
    }
    if (!keyOrItem || typeof keyOrItem !== 'object') return [];
    const sk = resolveSendKey(keyOrItem);
    if (sk) keys.add(sk);
    const reqKey = nonEmptyString(keyOrItem.requestKey) || nonEmptyString(keyOrItem.metadata?.requestKey);
    if (reqKey) keys.add(reqKey);
    const optId = nonEmptyString(keyOrItem.optimisticId) || nonEmptyString(keyOrItem.metadata?.optimisticId);
    if (optId) keys.add(optId);
    const id = canonicalId(keyOrItem);
    if (id) {
      keys.add(id);
      const aliasedSend = idToSendKey.get(id);
      if (aliasedSend) keys.add(aliasedSend);
    }
    if (sk) {
      const aliasedId = sendKeyToId.get(sk);
      if (aliasedId) keys.add(aliasedId);
    }
    return [...keys];
  }

  function bindSendKey(id, stableKey) {
    const cid = nonEmptyString(String(id ?? ''));
    const sk = nonEmptyString(String(stableKey ?? ''));
    if (!cid || !sk || cid === sk) return;
    setBounded(idToSendKey, cid, sk, limit);
    setBounded(sendKeyToId, sk, cid, limit);
  }

  function attachBoundIdentity(item) {
    if (!item || typeof item !== 'object') return item;
    const id = canonicalId(item);
    if (!id) return item;
    const bound = idToSendKey.get(id);
    if (!bound) return item;
    const existingReq = nonEmptyString(item.requestKey) || nonEmptyString(item.metadata?.requestKey);
    const existingOpt = nonEmptyString(item.optimisticId) || nonEmptyString(item.metadata?.optimisticId);
    if (existingReq || existingOpt) return item;
    if (bound.startsWith('optimistic-')) return { ...item, optimisticId: bound };
    return { ...item, requestKey: bound };
  }

  function markLiveWrite(keyOrItem, at = now()) {
    const stamp = typeof at === 'number' && Number.isFinite(at) ? at : now();
    const wall = now();
    if (keyOrItem && typeof keyOrItem === 'object') {
      const id = canonicalId(keyOrItem);
      const sk = resolveSendKey(keyOrItem);
      if (id && sk && id !== sk && !isOptimisticMessage(keyOrItem)) {
        bindSendKey(id, sk);
      }
    }
    for (const k of keysFor(keyOrItem)) {
      const prev = liveWrites.get(k);
      setBounded(liveWrites, k, prev !== undefined ? Math.max(prev, stamp) : stamp, limit);
      setBounded(liveWriteWallClock, k, wall, limit);
      pathDropped.delete(k);
    }
  }

  function lastLiveWrite(keyOrItem) {
    let latest;
    for (const k of keysFor(keyOrItem)) {
      const at = liveWrites.get(k);
      if (at !== undefined && (latest === undefined || at > latest)) latest = at;
    }
    return latest;
  }

  function lastLiveWriteWallClock(keyOrItem) {
    let latest;
    for (const k of keysFor(keyOrItem)) {
      const at = liveWriteWallClock.get(k);
      if (at !== undefined && (latest === undefined || at > latest)) latest = at;
    }
    return latest;
  }

  function addTombstone(keyOrItem, at = now()) {
    const stamp = typeof at === 'number' && Number.isFinite(at) ? at : now();
    for (const k of keysFor(keyOrItem)) {
      setBounded(tombstones, k, stamp, limit);
    }
  }

  function clearTombstone(keyOrItem) {
    for (const k of keysFor(keyOrItem)) {
      tombstones.delete(k);
    }
  }

  function isTombstoned(keyOrItem) {
    for (const k of keysFor(keyOrItem)) {
      if (tombstones.has(k)) return true;
    }
    return false;
  }

  function isPathDropped(keyOrItem) {
    for (const k of keysFor(keyOrItem)) {
      if (pathDropped.has(k)) return true;
    }
    return false;
  }

  function noteEntryEvent(keyOrItem, at = now()) {
    const key = resolveSendKey(keyOrItem);
    if (!key) return false;
    if (latchedKeys.has(key)) return false;
    const stamp = typeof at === 'number' && Number.isFinite(at) ? at : now();
    setBounded(entryEvents, key, stamp, limit);
    return true;
  }

  function hasEntryEvent(keyOrItem) {
    for (const k of keysFor(keyOrItem)) {
      if (entryEvents.has(k)) return true;
    }
    return false;
  }

  function isSnapshotLatched(keyOrItem) {
    for (const k of keysFor(keyOrItem)) {
      if (latchedKeys.has(k) && !entryEvents.has(k)) return true;
    }
    return false;
  }

  function getEntryOrigin(keyOrItem) {
    if (hasEntryEvent(keyOrItem)) return 'live';
    if (isSnapshotLatched(keyOrItem)) return 'snapshot';
    return 'unknown';
  }

  function latchIfUnseen(item, at) {
    const key = resolveSendKey(item);
    if (!key || entryEvents.has(key) || latchedKeys.has(key)) return;
    setBounded(latchedKeys, key, at, limit);
  }

  function mergeLiveMessage(prev, message, { at = now(), markWrite = true, noteEntry = false } = {}) {
    const prevList = Array.isArray(prev) ? prev : [];
    if (!message || typeof message !== 'object') return prevList;
    if (isTombstoned(message)) return prevList;

    const incomingId = canonicalId(message);
    const incomingKey = resolveSendKey(message);
    if (incomingId && incomingKey && incomingId !== incomingKey && !isOptimisticMessage(message)) {
      bindSendKey(incomingId, incomingKey);
    }
    if (markWrite) markLiveWrite(message, at);
    if (noteEntry) noteEntryEvent(message, at);

    // Find all matching entries (both by stable sendKey and canonical id so an
    // SSE-raced server row and a local optimistic placeholder collapse into one).
    const matchIndices = [];
    for (let i = 0; i < prevList.length; i += 1) {
      const row = prevList[i];
      const rowKey = resolveSendKey(row);
      const rowId = canonicalId(row);
      if ((incomingKey && rowKey === incomingKey) || (incomingId && rowId === incomingId)) {
        matchIndices.push(i);
      }
    }

    if (matchIndices.length === 0) {
      return sortBySeqPreservingUnsequenced([...prevList, attachBoundIdentity(message)]);
    }

    let merged = attachBoundIdentity(message);
    for (const idx of matchIndices) {
      const prevRow = prevList[idx];
      merged = preserveSendIdentity(merged, prevRow);
      // If a server row already had server-assigned fields (e.g. createdAt),
      // keep missing non-optimistic metadata without overwriting incoming fields.
      if (!isOptimisticMessage(prevRow) && !isOptimisticMessage(merged)) {
        merged = { ...prevRow, ...merged };
      }
    }

    const firstIndex = matchIndices[0];
    const matchSet = new Set(matchIndices);
    const next = [];
    for (let i = 0; i < prevList.length; i += 1) {
      if (i === firstIndex) next.push(merged);
      else if (!matchSet.has(i)) next.push(prevList[i]);
    }
    return sortBySeqPreservingUnsequenced(next);
  }

  function reconcileMessages(prev, snapshot, { requestedAt, reason = 'snapshot', authoritative } = {}) {
    const prevList = Array.isArray(prev) ? prev : [];
    const snapList = Array.isArray(snapshot) ? snapshot : [];
    const hasStamp = typeof requestedAt === 'number' && Number.isFinite(requestedAt);
    const isAuthoritative = authoritative !== undefined ? Boolean(authoritative) : reason !== 'incremental';
    const wallNow = now();
    const dropped = [];
    const preserved = [];

    // Non-authoritative (incremental delta) path: merge into prev without dropping existing rows.
    if (!isAuthoritative) {
      let merged = prevList.filter(m => !isTombstoned(m));
      for (const rawSnap of snapList) {
        if (!rawSnap || typeof rawSnap !== 'object') continue;
        const snapMsg = attachBoundIdentity(rawSnap);
        if (isTombstoned(snapMsg)) continue;
        const snapKey = resolveSendKey(snapMsg);
        const snapId = canonicalId(snapMsg);
        const existing = merged.find(m =>
          (snapKey && resolveSendKey(m) === snapKey) || (snapId && canonicalId(m) === snapId)
        );
        if (existing) {
          const liveTime = lastLiveWrite(existing);
          const keepLive = !isOptimisticMessage(existing) && liveTime !== undefined && (!hasStamp || liveTime >= requestedAt);
          if (keepLive) {
            const enriched = preserveSendIdentity(existing, snapMsg);
            merged = merged.map(m => (m === existing ? enriched : m));
          } else {
            const upgraded = preserveSendIdentity(snapMsg, existing);
            const cid = canonicalId(upgraded);
            const sk = resolveSendKey(upgraded);
            if (cid && sk && cid !== sk && !isOptimisticMessage(upgraded)) bindSendKey(cid, sk);
            merged = mergeLiveMessage(merged, upgraded, { markWrite: false, noteEntry: false });
          }
        } else {
          if (reason !== 'incremental') latchIfUnseen(snapMsg, wallNow);
          merged = mergeLiveMessage(merged, snapMsg, { markWrite: false, noteEntry: false });
        }
      }
      return { messages: merged, dropped, preserved };
    }

    // Authoritative snapshot path:
    // Build lookup indexes of prev by sendKey and canonical id.
    const prevBySendKey = new Map();
    const prevById = new Map();
    for (let i = 0; i < prevList.length; i += 1) {
      const row = prevList[i];
      const sk = resolveSendKey(row);
      const cid = canonicalId(row);
      if (sk && !prevBySendKey.has(sk)) prevBySendKey.set(sk, i);
      if (cid && !prevById.has(cid)) prevById.set(cid, i);
    }

    const baseMessages = [];
    const baseIndexBySendKey = new Map();
    const baseIndexById = new Map();
    const matchedPrevIndices = new Set();

    for (const rawSnap of snapList) {
      if (!rawSnap || typeof rawSnap !== 'object') continue;
      let snapMsg = attachBoundIdentity(rawSnap);
      if (isTombstoned(snapMsg)) continue;

      const snapKey = resolveSendKey(snapMsg);
      const snapId = canonicalId(snapMsg);

      // Find matching prev row(s): both by sendKey and canonical id.
      const prevIdxByKey = snapKey ? prevBySendKey.get(snapKey) : undefined;
      const prevIdxById = snapId ? prevById.get(snapId) : undefined;
      const matchIdx = prevIdxByKey !== undefined ? prevIdxByKey : prevIdxById;
      if (prevIdxByKey !== undefined) matchedPrevIndices.add(prevIdxByKey);
      if (prevIdxById !== undefined) matchedPrevIndices.add(prevIdxById);

      let chosen = snapMsg;
      if (matchIdx !== undefined) {
        const liveCopy = prevList[matchIdx];
        const secondaryCopy = prevIdxById !== undefined && prevIdxById !== matchIdx ? prevList[prevIdxById] : null;
        const liveTime = lastLiveWrite(liveCopy);

        if (isOptimisticMessage(liveCopy) && !isOptimisticMessage(snapMsg)) {
          // Server row confirms and supersedes the optimistic placeholder while keeping its sendKey.
          chosen = preserveSendIdentity(snapMsg, liveCopy);
        } else if (liveTime !== undefined && (!hasStamp || liveTime >= requestedAt)) {
          // Live-written at or after fetch started: live copy is fresher than snapshot DB copy.
          chosen = preserveSendIdentity(liveCopy, snapMsg);
        } else {
          chosen = preserveSendIdentity(snapMsg, liveCopy);
        }
        if (secondaryCopy) chosen = preserveSendIdentity(chosen, secondaryCopy);
      } else {
        latchIfUnseen(chosen, wallNow);
      }

      const chosenId = canonicalId(chosen);
      const chosenKey = resolveSendKey(chosen);
      if (chosenId && chosenKey && chosenId !== chosenKey && !isOptimisticMessage(chosen)) {
        bindSendKey(chosenId, chosenKey);
      }

      // Deduplicate within snapshot itself.
      const existingBaseIdx = (chosenKey && baseIndexBySendKey.get(chosenKey)) ??
        (chosenId && baseIndexById.get(chosenId));
      if (existingBaseIdx !== undefined) {
        baseMessages[existingBaseIdx] = preserveSendIdentity(chosen, baseMessages[existingBaseIdx]);
      } else {
        const nextIdx = baseMessages.length;
        baseMessages.push(chosen);
        if (chosenKey) baseIndexBySendKey.set(chosenKey, nextIdx);
        if (chosenId) baseIndexById.set(chosenId, nextIdx);
      }
    }

    // Reconcile prev messages omitted from the snapshot.
    const baseSendKeys = new Set(baseMessages.map(resolveSendKey).filter(Boolean));
    const baseIds = new Set(baseMessages.map(canonicalId).filter(Boolean));
    const snapshotMinSeq = snapList.length >= ROOM2_TAIL_WINDOW_LIMIT
      ? snapList.reduce((min, m) => (hasNumericSeq(m) ? Math.min(min, m.seq) : min), Infinity)
      : -Infinity;

    let merged = baseMessages;
    for (let i = 0; i < prevList.length; i += 1) {
      if (matchedPrevIndices.has(i)) continue;
      const liveMsg = prevList[i];
      if (!liveMsg || typeof liveMsg !== 'object') continue;
      if (isTombstoned(liveMsg)) continue;

      const sk = resolveSendKey(liveMsg);
      const cid = canonicalId(liveMsg);
      if ((sk && baseSendKeys.has(sk)) || (cid && baseIds.has(cid))) continue;

      // Preserve historical rows outside a capped tail window (e.g. delivery view's last 100 messages).
      if (hasNumericSeq(liveMsg) && liveMsg.seq < snapshotMinSeq) {
        merged = insertHeldMessage(merged, liveMsg, prevList, i, resolveSendKey);
        preserved.push(sk || cid);
        continue;
      }

      if (isOptimisticMessage(liveMsg)) {
        // Optimistic placeholder not yet echoed/claimed by server: preserve in place.
        merged = insertHeldMessage(merged, liveMsg, prevList, i, resolveSendKey);
        preserved.push(sk || cid);
        continue;
      }

      const liveTime = lastLiveWrite(liveMsg);
      const hasProofToDrop = hasStamp && (liveTime === undefined || requestedAt > liveTime);
      if (!hasProofToDrop) {
        // Fetch predates (or raced with) the live write: merge-only, preserve in place.
        merged = insertHeldMessage(merged, liveMsg, prevList, i, resolveSendKey);
        preserved.push(sk || cid);
      } else {
        // Authoritative server exclusion: record drop so VanishGuard won't resurrect it.
        const dropKey = sk || cid;
        dropped.push(dropKey);
        for (const k of keysFor(liveMsg)) {
          setBounded(pathDropped, k, wallNow, limit);
        }
      }
    }

    // If all non-optimistic rows carry seq, normalize order cleanly while keeping unsequenced optimistic rows intact.
    if (merged.some(hasNumericSeq) && merged.every(m => hasNumericSeq(m) || isOptimisticMessage(m))) {
      merged = sortBySeqPreservingUnsequenced(merged);
    }

    return { messages: merged, dropped, preserved };
  }

  function applyPatch(prev, patch) {
    const result = applyMetadataPatch(prev, patch);
    if ((!prev || extractEntityId(prev) !== extractEntityId(patch)) && Array.isArray(result?.messages)) {
      return { ...result, messages: result.messages.filter(m => !isTombstoned(m)) };
    }
    return result;
  }

  function checkVanishGuard(prev, next, context = {}) {
    const prevList = Array.isArray(prev) ? prev : [];
    const nextList = Array.isArray(next) ? next : [];
    const currentNow = typeof context?.at === 'number' && Number.isFinite(context.at) ? context.at : now();

    const nextSendKeys = new Set(nextList.map(resolveSendKey).filter(Boolean));
    const nextIds = new Set(nextList.map(canonicalId).filter(Boolean));

    const lost = [];
    for (let i = 0; i < prevList.length; i += 1) {
      const m = prevList[i];
      if (!m || typeof m !== 'object') continue;
      const sk = resolveSendKey(m);
      const cid = canonicalId(m);
      if ((sk && nextSendKeys.has(sk)) || (cid && nextIds.has(cid))) continue;
      if (isTombstoned(m)) continue;
      if (isPathDropped(m)) continue;

      const wallAt = lastLiveWriteWallClock(m);
      if (wallAt !== undefined && currentNow - wallAt < vanishGuardWindowMs) {
        lost.push({ message: m, index: i });
      }
    }

    if (lost.length === 0) {
      return { messages: nextList, lost: [], healed: false, violation: null };
    }

    let restored = nextList;
    for (const entry of lost) {
      restored = insertHeldMessage(restored, entry.message, prevList, entry.index, resolveSendKey);
    }
    if (restored.some(hasNumericSeq) && restored.every(m => hasNumericSeq(m) || isOptimisticMessage(m))) {
      restored = sortBySeqPreservingUnsequenced(restored);
    }

    const lostMessages = lost.map(entry => entry.message);
    const violation = {
      lost: lostMessages,
      lostKeys: lostMessages.map(m => resolveSendKey(m) || canonicalId(m)),
      context: context ?? {},
      at: currentNow,
    };
    if (typeof onVanishGuard === 'function') {
      onVanishGuard(violation);
    }
    return { messages: restored, lost: lostMessages, healed: true, violation };
  }

  function reconcileDeliverySnapshot(prev, snapshot, { requestedAt, reason = 'snapshot', authoritative, scope } = {}) {
    if (!snapshot || typeof snapshot !== 'object') return prev ?? null;
    const hasStamp = typeof requestedAt === 'number' && Number.isFinite(requestedAt);
    const prevId = extractEntityId(prev);
    const snapId = extractEntityId(snapshot);
    const scopeKey = extractScopeKey(snapshot, scope);

    if (!prev || (prevId && snapId && prevId !== snapId)) {
      if (scopeKey && hasStamp) setBounded(lastAppliedRequestAt, scopeKey, requestedAt, limit);
      if (!Array.isArray(snapshot.messages)) {
        rememberSnapshotRequestedAt(snapshot, requestedAt);
        return snapshot;
      }
      const { messages } = reconcileMessages([], snapshot.messages, { requestedAt, reason, authoritative });
      const adopted = { ...snapshot, messages };
      rememberSnapshotRequestedAt(adopted, requestedAt);
      return adopted;
    }

    // Revision / lastSeq fence: never allow a lower-revision or regressed-lastSeq snapshot to revert state.
    const prevRev = typeof prev.revision === 'number' ? prev.revision : null;
    const snapRev = typeof snapshot.revision === 'number' ? snapshot.revision : null;
    const prevRoomRev = typeof prev.room?.revision === 'number' ? prev.room.revision : null;
    const snapRoomRev = typeof snapshot.room?.revision === 'number' ? snapshot.room.revision : null;
    const prevLastSeq = typeof prev.room?.lastSeq === 'number' ? prev.room.lastSeq
      : (typeof prev.lastSeq === 'number' ? prev.lastSeq : null);
    const snapLastSeq = typeof snapshot.room?.lastSeq === 'number' ? snapshot.room.lastSeq
      : (typeof snapshot.lastSeq === 'number' ? snapshot.lastSeq : null);

    const revRegressed = prevRev !== null && snapRev !== null && snapRev < prevRev;
    const sameOrLowerRev = prevRev === null || snapRev === null || snapRev <= prevRev;
    const roomRevRegressed = sameOrLowerRev && prevRoomRev !== null && snapRoomRev !== null && snapRoomRev < prevRoomRev;
    const sameOrLowerRoomRev = sameOrLowerRev && (prevRoomRev === null || snapRoomRev === null || snapRoomRev <= prevRoomRev);
    const lastSeqRegressed = sameOrLowerRoomRev && prevLastSeq !== null && snapLastSeq !== null && snapLastSeq < prevLastSeq;

    if (revRegressed || roomRevRegressed || lastSeqRegressed) {
      return prev;
    }

    // Same revision & lastSeq, but fetch started strictly before an already-applied fetch: ignore stale response.
    const prevAppliedAt = scopeKey ? lastAppliedRequestAt.get(scopeKey) : undefined;
    const strictlyNewerRev = (prevRev !== null && snapRev !== null && snapRev > prevRev) ||
      (prevRoomRev !== null && snapRoomRev !== null && snapRoomRev > prevRoomRev) ||
      (prevLastSeq !== null && snapLastSeq !== null && snapLastSeq > prevLastSeq);

    if (!strictlyNewerRev && hasStamp && prevAppliedAt !== undefined && requestedAt < prevAppliedAt) {
      return prev;
    }

    if (scopeKey && hasStamp) {
      const nextStamp = prevAppliedAt !== undefined ? Math.max(prevAppliedAt, requestedAt) : requestedAt;
      setBounded(lastAppliedRequestAt, scopeKey, nextStamp, limit);
    }

    if (!Array.isArray(snapshot.messages)) {
      const nextWithoutMessages = Object.hasOwn(prev, 'messages') ? { ...snapshot, messages: prev.messages } : snapshot;
      rememberSnapshotRequestedAt(nextWithoutMessages, requestedAt);
      return nextWithoutMessages;
    }

    const { messages } = reconcileMessages(prev.messages ?? [], snapshot.messages, {
      requestedAt,
      reason,
      authoritative,
    });
    const guarded = checkVanishGuard(prev.messages ?? [], messages, {
      source: 'reconcileDeliverySnapshot',
      deliveryId: snapId,
      requestedAt,
    }).messages;

    const maxMsgSeq = guarded.reduce((max, m) => (hasNumericSeq(m) ? Math.max(max, m.seq) : max), 0);
    const next = { ...snapshot, messages: guarded };
    if (next.room && typeof next.room === 'object' && typeof next.room.lastSeq === 'number' && maxMsgSeq > next.room.lastSeq) {
      next.room = { ...next.room, lastSeq: maxMsgSeq };
    }
    rememberSnapshotRequestedAt(next, requestedAt);
    return next;
  }

  function reset() {
    liveWrites.clear();
    liveWriteWallClock.clear();
    tombstones.clear();
    pathDropped.clear();
    entryEvents.clear();
    latchedKeys.clear();
    idToSendKey.clear();
    sendKeyToId.clear();
    lastAppliedRequestAt.clear();
  }

  return {
    sendKey: resolveSendKey,
    bindSendKey,
    markLiveWrite,
    lastLiveWrite,
    getLiveWriteTime: lastLiveWrite,
    addTombstone,
    clearTombstone,
    isTombstoned,
    isPathDropped,
    noteEntryEvent,
    hasEntryEvent,
    isSnapshotLatched,
    getEntryOrigin,
    mergeLiveMessage,
    reconcileMessages,
    applyMetadataPatch: applyPatch,
    checkVanishGuard,
    reconcileDeliverySnapshot,
    getSnapshotRequestedAt,
    isTurnTransition,
    reset,
  };
}

export function reconcileMessages(prev, snapshot, options = {}) {
  const ledger = options?.ledger ?? createThreadLedger();
  return ledger.reconcileMessages(prev, snapshot, options);
}

export function checkVanishGuard(prev, next, context = {}) {
  const ledger = context?.ledger ?? createThreadLedger({ onVanishGuard: context?.onVanishGuard });
  return ledger.checkVanishGuard(prev, next, context);
}

export function reconcileDeliverySnapshot(prev, snapshot, options = {}) {
  const ledger = options?.ledger ?? createThreadLedger();
  return ledger.reconcileDeliverySnapshot(prev, snapshot, options);
}

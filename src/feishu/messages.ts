// Adapted from Hermes Agent (MIT), copyright 2025 Nous Research.
// See HERMES-LICENSE and SOURCE.md in this directory.
type ObjectValue = Record<string, unknown>;
type Mention = { key?: string; name?: string; id?: { open_id?: string } };
export type MessageEvent = {
  sender?: unknown;
  message?: { message_type?: string; content?: string; mentions?: Mention[]; [key: string]: unknown };
  [key: string]: unknown;
};
const object = (value: unknown): ObjectValue => value !== null && typeof value === 'object' && !Array.isArray(value) ? value as ObjectValue : {};
const string = (value: unknown): string => typeof value === 'string' ? value : '';
const escapeMarkdown = (text: string): string => text.replace(/([\\`*_{}\[\]()#+\-!|>~])/g, '\\$1');
const codeSpan = (text: string): string => {
  const fence = '`'.repeat(Math.max(0, ...[...text.matchAll(/`+/g)].map(m => m[0].length)) + 1);
  return fence + (text.startsWith('`') || text.endsWith('`') ? ` ${text} ` : text) + fence;
};
export const markdownHint = /(^\|.*\|\s*\n\|[-:|\s]+\|)|(^#{1,6}\s)|(^\s*[-*]\s)|(^\s*\d+\.\s)|(^\s*---+\s*$)|(```)|(`[^`\n]+`)|(\*\*[^*\n].+?\*\*)|(~~[^~\n].+?~~)|(<u>.+?<\/u>)|(\*[^*\n]+\*)|(\[[^\]]+\]\([^)]+\))|(^>\s)/m;

function cleanText(text: string, mentions = new Map<string, Mention>()): string {
  return text.replace(/@_user_\d+/g, key => {
    const ref = mentions.get(key);
    return ref ? `@${ref.name || ref.id?.open_id || 'user'}` : ' ';
  }).replaceAll('@_all', '@all').replace(/\r\n?/g, '\n').split('\n')
    .map(line => line.replace(/\s+/g, ' ').trim()).filter(Boolean).join('\n').replace(/[ \t]{2,}/g, ' ').trim();
}
function stripSelf(text: string, mentions: Mention[], botId: string): string {
  const names = mentions.filter(m => m.id?.open_id === botId).map(m => `@${m.name || m.id?.open_id || 'user'}`);
  let remaining = text.trimStart();
  while (true) {
    const name = names.find(n => remaining.startsWith(n) && (!remaining[n.length] || /[ \t\n\r.,;:!?、，。；：！？()[\]{}<>"'`]/.test(remaining[n.length]!)));
    if (!name) break;
    remaining = remaining.slice(name.length).trimStart();
  }
  while (true) {
    const tail = remaining.match(/[ \t\n\r.!?。！？]*$/)![0];
    const body = remaining.slice(0, remaining.length - tail.length);
    const name = names.find(n => body.endsWith(n));
    if (!name) return remaining;
    remaining = body.slice(0, -name.length).trimEnd() + tail;
  }
}
function postPayload(value: unknown): ObjectValue {
  const p = object(value);
  if (Array.isArray(p.content)) return p;
  for (const candidate of [p.post, p.zh_cn, p.en_us, ...Object.values(p)]) {
    const q = object(candidate);
    if (Array.isArray(q.content)) return q;
    for (const nested of [q.zh_cn, q.en_us, ...Object.values(q)]) if (Array.isArray(object(nested).content)) return object(nested);
  }
  return {};
}

export function normalizeEvent(data: MessageEvent, botId: string): MessageEvent {
  const raw = structuredClone(data);
  const message = raw.message;
  if (!message || !['text', 'post', 'image', 'file'].includes(message.message_type ?? '')) return raw;
  let payload: ObjectValue;
  try { payload = object(JSON.parse(message.content ?? '{}')); } catch { payload = {}; }
  const mentions = message.mentions ?? [];
  const refs = new Map(mentions.filter(m => m.key).map(m => [m.key!, m]));
  const images: string[] = [];
  const files: { key: string; name: string }[] = [];
  let unsupported = false;
  function render(value: unknown): string {
    if (typeof value === 'string') return value;
    const e = object(value), tag = string(e.tag).trim().toLowerCase();
    const text = string(e.text);
    if (tag === 'text') {
      const style = object(e.style), enabled = (key: string) => [true, 1, 'true'].includes(style[key] as string | number | boolean);
      if (enabled('code')) return codeSpan(text);
      let result = escapeMarkdown(text);
      for (const [key, before, after] of [['bold', '**', '**'], ['italic', '*', '*'], ['underline', '<u>', '</u>'], ['strikethrough', '~~', '~~']]) {
        if (result && enabled(key!)) result = before + result + after;
      }
      return result;
    }
    if (tag === 'a') { const href = string(e.href).trim(), label = (text || href).trim(); return label ? (href ? `[${escapeMarkdown(label)}](${href})` : escapeMarkdown(label)) : ''; }
    if (tag === 'at') {
      if (e.user_id === '@_all') return '@all';
      const ref = refs.get(string(e.user_id).trim());
      return `@${escapeMarkdown(ref?.name || ref?.id?.open_id || string(e.user_name) || 'user')}`;
    }
    if (['img', 'image'].includes(tag)) {
      const key = string(e.image_key).trim(); if (key && !images.includes(key)) images.push(key);
      const alt = (text || string(e.alt)).trim(); return alt ? `[Image: ${alt}]` : '[Image]';
    }
    if (tag === 'file') { files.push({ key: string(e.file_key), name: string(e.file_name) }); return ''; }
    if (['media', 'audio', 'video'].includes(tag)) { unsupported = true; return ''; }
    if (['emotion', 'emoji'].includes(tag)) { const label = (text || string(e.emoji_type)).trim(); return label ? `:${escapeMarkdown(label)}:` : '[Emoji]'; }
    if (tag === 'br') return '\n';
    if (['hr', 'divider'].includes(tag)) return '\n\n---\n\n';
    if (tag === 'code') return codeSpan(text || string(e.content));
    if (['code_block', 'pre'].includes(tag)) {
      const lang = (string(e.language) || string(e.lang)).trim().replace(/[\r\n]/g, ' ');
      const code = (text || string(e.content)).replaceAll('\r\n', '\n');
      return `\`\`\`${lang}\n${code}${code.endsWith('\n') ? '' : '\n'}\`\`\``;
    }
    return ['text', 'title', 'content', 'children', 'elements'].map(key => nested(e[key])).filter(Boolean).join(' ');
  }
  function nested(value: unknown): string {
    if (typeof value === 'string') return escapeMarkdown(value);
    if (Array.isArray(value)) return value.map(nested).filter(Boolean).join(' ');
    if (value && typeof value === 'object') return render(value) || Object.values(value).map(nested).filter(Boolean).join(' ');
    return '';
  }
  let text = '';
  if (message.message_type === 'text') text = cleanText(string(payload.text), refs);
  else if (message.message_type === 'file') {
    files.push({ key: string(payload.file_key), name: string(payload.file_name) });
  } else if (message.message_type === 'image') {
    const key = string(payload.image_key).trim(); if (key) images.push(key); else unsupported = true;
    text = cleanText(string(payload.text) || string(payload.alt), refs);
  } else {
    const post = postPayload(payload);
    const parts = [cleanText(string(post.title))];
    for (const row of (Array.isArray(post.content) ? post.content : [])) if (Array.isArray(row)) parts.push(cleanText(row.map(render).join('')));
    text = parts.filter(Boolean).join('\n').trim() || '[Rich text message]';
  }
  message.message_type = unsupported ? 'unsupported' : 'text';
  if (!unsupported) message.content = JSON.stringify({ text: stripSelf(text, mentions, botId), image_keys: images, ...(files.length ? { files } : {}) });
  return raw;
}

export function markdownRows(content: string): { tag: 'md'; text: string }[][] {
  if (!content.includes('```')) return [[{ tag: 'md', text: content }]];
  const rows: { tag: 'md'; text: string }[][] = [];
  let current: string[] = [], inside = false;
  const flush = () => { const text = current.join('\n'); if (text.trim()) rows.push([{ tag: 'md', text }]); current = []; };
  for (const line of content.split(/\r?\n/)) {
    if ((inside ? /^```\s*$/ : /^```([^\n`]*)\s*$/).test(line.trim())) {
      if (!inside) flush(); current.push(line); inside = !inside; if (!inside) flush();
    } else current.push(line);
  }
  flush(); return rows.length ? rows : [[{ tag: 'md', text: content }]];
}
export function outbound(text: string, preferPost = false): { msg_type: 'post' | 'text'; content: string } {
  return preferPost || markdownHint.test(text)
    ? { msg_type: 'post', content: JSON.stringify({ zh_cn: { content: markdownRows(text) } }) }
    : { msg_type: 'text', content: JSON.stringify({ text }) };
}

export function splitMessage(content: string, limit = 3000): string[] {
  if (!Number.isSafeInteger(limit) || limit < 64) throw new Error('Invalid message limit');
  const length = (s: string) => [...s].length;
  if (length(content) <= limit) return [content];
  const chunks: string[] = [];
  let remaining = [...content], carry: string | null = null;
  while (remaining.length) {
    const prefix: string = carry === null ? '' : `\`\`\`${carry}\n`;
    const budget = limit - 24 - length(prefix) - 4;
    if (budget < 1) throw new Error('Code fence language exceeds message limit');
    let take = Math.min(budget, remaining.length);
    if (remaining.length > take) {
      const region = remaining.slice(0, take);
      let split = region.lastIndexOf('\n');
      if (split < Math.floor(take / 2)) split = region.lastIndexOf(' ');
      if (split > 0) take = split;
    }
    const candidate = remaining.slice(0, take);
    const ticks = candidate.filter(char => char === '`').length - candidate.join('').split('\\`').length + 1;
    if (ticks % 2 === 1) {
      let last = candidate.lastIndexOf('`');
      while (last > 0 && candidate[last - 1] === '\\') last = candidate.lastIndexOf('`', last - 1);
      if (last > 0) {
        const before = candidate.slice(0, last);
        const split = Math.max(before.lastIndexOf(' '), before.lastIndexOf('\n'));
        if (split > Math.floor(budget / 4)) take = split;
      }
    }
    const body = remaining.slice(0, take).join(''); remaining = [...remaining.slice(take).join('').trimStart()];
    let inside: boolean = carry !== null;
    let language: string = carry ?? '';
    for (const line of body.split('\n')) if (line.trim().startsWith('```')) {
      inside = !inside; language = inside ? (line.trim().slice(3).trim().split(/\s/)[0] ?? '') : '';
    }
    carry = inside ? language : null;
    chunks.push(prefix + body + (inside ? '\n```' : ''));
  }
  return chunks.map((chunk, i) => `${chunk} (${i + 1}/${chunks.length})`);
}

export function approvalCard(token: string, description: string) {
  return {
    config: { wide_screen_mode: true },
    header: { title: { content: '请求单次批准', tag: 'plain_text' }, template: 'orange' },
    elements: [
      { tag: 'markdown', content: description },
      { tag: 'action', actions: [
        { tag: 'button', text: { tag: 'plain_text', content: '批准本次' }, type: 'primary', value: { god_action: 'approve', token } },
        { tag: 'button', text: { tag: 'plain_text', content: '拒绝' }, type: 'danger', value: { god_action: 'deny', token } },
      ] },
    ],
  };
}

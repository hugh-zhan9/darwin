/** JSON 2.0 renders headings, tables and code fences; keep Markdown blocks intact. */
export function markdownCard({ title, body, template = 'blue', footer }) {
  const text = String(body ?? '').trim() || '（无输出）';
  const chars = [...text];
  const card = {
    schema: '2.0',
    config: { width_mode: 'fill' },
    header: { title: { content: String(title ?? '定时任务').slice(0, 50), tag: 'plain_text' }, template },
    body: { elements: [] },
  };
  const render = count => {
    card.body.elements = [
      { tag: 'markdown', content: chars.slice(0, count).join('') },
      ...(count < chars.length ? [{ tag: 'markdown', content: '……内容过长，已截断。' }] : []),
      ...(footer ? [{ tag: 'markdown', content: String(footer).slice(0, 200), text_size: 'notation' }] : []),
    ];
    return Buffer.byteLength(JSON.stringify(card), 'utf8');
  };
  let count = Math.min(chars.length, 9000);
  if (render(count) > 30000) {
    let low = 0, high = count;
    while (low < high) {
      const middle = Math.ceil((low + high) / 2);
      if (render(middle) <= 30000) low = middle; else high = middle - 1;
    }
    count = low;
  }
  render(count);
  return card;
}

export const plain = content => ({ tag: 'plain_text', content: String(content) });
export const escapeCardText = value => String(value ?? '').replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replace(/[\\`*_\[\]~]/g, '\\$&');
export const cardMarkdown = content => ({ tag: 'markdown', content });
export function actionButton(label, token, { name, submit = false, primary = false } = {}) {
  return { tag: 'button', text: plain(label), type: primary ? 'primary' : 'default',
    behaviors: [{ type: 'callback', value: { god_action: 'manage', token } }],
    ...(name ? { name } : {}), ...(submit ? { form_action_type: 'submit' } : {}) };
}
/** Keep related actions inline; narrow clients can wrap columns naturally. */
export const buttonRow = (...buttons) => ({ tag: 'column_set', flex_mode: 'flow',
  columns: buttons.map(button => ({ tag: 'column', width: 'auto', elements: [button] })) });
export function cardInput(name, label, value = '', { max = 1000, multiline = false, required = false } = {}) {
  return { tag: 'input', name, label: plain(label), label_position: 'top', default_value: value, width: 'fill',
    max_length: max, required, ...(multiline ? { input_type: 'multiline_text', rows: 3 } : {}) };
}
export function cardSelect(name, label, options, selected) {
  return { tag: 'select_static', name, placeholder: plain(label), width: 'fill', initial_option: selected,
    options: options.map(([value, text]) => ({ value, text: plain(text) })) };
}
export const cardForm = (name, elements) => ({ tag: 'form', name, elements });
export function managementCard(title, elements) {
  const card = { schema: '2.0', config: { width_mode: 'fill' }, header: { title: plain(title), template: 'blue' }, body: { elements } };
  if (Buffer.byteLength(JSON.stringify(card), 'utf8') > 30000) throw new Error('管理卡片内容过长，请缩小查询范围。');
  return card;
}

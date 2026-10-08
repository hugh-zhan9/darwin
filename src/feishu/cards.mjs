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

import React, {useState} from 'react';
import {api} from './api.mjs';

const TYPE_LABELS = {
  world: '事实',
  experience: '经验',
  observation: '观察',
  opinion: '观点',
  note: '笔记'
};

export function MemoryRecallChip({projectId, memoryRecall}) {
  const [editingId, setEditingId] = useState(null);
  const [draft, setDraft] = useState('');
  const [saving, setSaving] = useState(false);
  const [feedback, setFeedback] = useState({});

  if (!memoryRecall || memoryRecall.status === 'disabled' || memoryRecall.status === 'empty') {
    return null;
  }

  if (memoryRecall.status === 'error') {
    return (
      <div className="memory-recall-bar is-error" role="status">
        <span>记忆服务暂不可用（本次未召回历史经验）</span>
      </div>
    );
  }

  const items = memoryRecall.items ?? [];
  if (!items.length) return null;

  async function submitCorrection(item) {
    const content = draft.trim();
    if (!content || saving) return;
    setSaving(true);
    setFeedback(prev => ({...prev, [item.id]: null}));
    try {
      const title = '纠偏：' + String(item.text || '').replace(/\s+/g, ' ').trim().slice(0, 60);
      await api('/memory/retain', {
        projectId,
        kind: 'correction',
        ...(item.id ? {documentId: `darwin:correction:${item.id}`.slice(0, 200)} : {}),
        title,
        content,
        tags: ['correction']
      });
      setEditingId(null);
      setDraft('');
      setFeedback(prev => ({...prev, [item.id]: {ok: true, text: '已记录纠偏，下次召回生效。'}}));
    } catch (e) {
      setFeedback(prev => ({...prev, [item.id]: {ok: false, text: e.message}}));
    } finally {
      setSaving(false);
    }
  }

  return (
    <details className="subtle-details memory-recall-chip" aria-label="已引用项目记忆">
      <summary>已引用 {items.length} 条项目记忆（点击查看或纠偏）</summary>
      <div className="memory-recall-list">
        {items.map(item => {
          const isEditing = editingId === item.id;
          const note = feedback[item.id];
          return (
            <div className="memory-recall-item" key={item.id}>
              <div className="row between">
                <span className="cap-chip">{TYPE_LABELS[String(item.type || '').toLowerCase()] ?? item.type ?? '记忆'}</span>
                {projectId && (
                  <button
                    type="button"
                    className="text-button"
                    onClick={() => {
                      if (isEditing) {
                        setEditingId(null);
                        setDraft('');
                      } else {
                        setEditingId(item.id);
                        setDraft('');
                      }
                    }}
                  >
                    {isEditing ? '收起' : '纠正'}
                  </button>
                )}
              </div>
              <p>{item.text}</p>
              {note && (
                <p className={note.ok ? 'subtle' : 'alert'} role={note.ok ? 'status' : 'alert'}>
                  {note.text}
                </p>
              )}
              {isEditing && (
                <div className="memory-correction-box">
                  <textarea
                    rows={2}
                    value={draft}
                    disabled={saving}
                    placeholder="写明正确结论或事实纠偏，提交后将覆盖同条纠偏记录…"
                    onChange={e => setDraft(e.target.value)}
                  />
                  <div className="row" style={{marginTop: 8}}>
                    <button
                      type="button"
                      className="primary"
                      disabled={saving || !draft.trim()}
                      onClick={() => submitCorrection(item)}
                    >
                      {saving ? '提交中…' : '提交纠偏'}
                    </button>
                    <button
                      type="button"
                      disabled={saving}
                      onClick={() => { setEditingId(null); setDraft(''); }}
                    >
                      取消
                    </button>
                  </div>
                </div>
              )}
            </div>
          );
        })}
      </div>
    </details>
  );
}

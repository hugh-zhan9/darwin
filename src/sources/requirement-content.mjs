/** Development inputs only. Workflow status, people and schedules are coordination metadata. */
export function requirementContent(fact) {
  const rows = values => (values ?? []).map(({ key, name, text, links }) => ({ key, name, text, ...(links ? { links: [...links].sort() } : {}) })).sort((a, b) => a.key.localeCompare(b.key));
  return { title: fact.title, body: fact.body, documents: rows(fact.requirementContext?.documents), descriptions: rows(fact.requirementContext?.descriptions) };
}

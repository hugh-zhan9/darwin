// Keep legacy Codex IDs byte-for-byte stable; other adapters own a namespace.
export const backendOf = id => id?.includes(':') ? id.slice(0, id.indexOf(':')) : 'codex';
export const nativeId = id => id?.includes(':') ? id.slice(id.indexOf(':') + 1) : id;
export const sessionId = (backend, id) => backend === 'codex' ? id : `${backend}:${id}`;

export const displayId = id => backendOf(id) === 'pi' ? id : nativeId(id);

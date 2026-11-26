// REST client. Errors carry {status, code} for nice messages.
export class ApiError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

async function req(method, path, body, { raw = false, signal } = {}) {
  let res;
  try {
    res = await fetch(path, {
      method,
      credentials: 'same-origin',
      headers: body !== undefined ? { 'content-type': 'application/json' } : undefined,
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal,
    });
  } catch (err) {
    if (err.name === 'AbortError') throw err;
    throw new ApiError(0, 'network', 'You appear to be offline');
  }
  if (raw && res.ok) return res;
  const data = res.status === 204 ? null : await res.json().catch(() => null);
  if (!res.ok) throw new ApiError(res.status, data?.error?.code || 'error', data?.error?.message || `Request failed (${res.status})`);
  return data;
}

const qs = (o) => {
  const p = new URLSearchParams();
  for (const [k, v] of Object.entries(o)) if (v !== undefined && v !== null && v !== '') p.set(k, v);
  const s = p.toString();
  return s ? `?${s}` : '';
};

export const api = {
  session: () => req('GET', '/api/session'),
  switchWorkspace: (workspaceId) => req('POST', '/api/session', { workspaceId }),
  config: () => req('GET', '/api/config'),
  list: (q, opts) => req('GET', `/api/transcriptions${qs(q)}`, undefined, opts),
  get: (id) => req('GET', `/api/transcriptions/${id}`),
  create: (body) => req('POST', '/api/transcriptions', body),
  update: (id, patch) => req('PATCH', `/api/transcriptions/${id}`, patch),
  remove: (id, permanent = false) => req('DELETE', `/api/transcriptions/${id}${permanent ? '?permanent=true' : ''}`),
  restore: (id) => req('POST', `/api/transcriptions/${id}/restore`),
  duplicate: (id) => req('POST', `/api/transcriptions/${id}/duplicate`),
  bulk: (action, ids) => req('POST', '/api/transcriptions/bulk', { action, ids }),
  emptyTrash: () => req('DELETE', '/api/trash'),
  rewrite: (id, style, save = false) => req('POST', `/api/transcriptions/${id}/rewrite`, { style, save }),
  rewriteText: (text, style) => req('POST', '/api/ai/rewrite', { text, style }),
  stats: () => req('GET', '/api/stats'),
  profile: () => req('GET', '/api/profile'),
  reassess: (id, ai = true) => req('POST', `/api/transcriptions/${id}/insights`, { ai }),
  vocabulary: () => req('GET', '/api/vocabulary'),
  addVocabulary: (terms) => req('POST', '/api/vocabulary', { terms }),
  removeVocabulary: (id) => req('DELETE', `/api/vocabulary/${id}`),
  tts: (body) => req('POST', '/api/tts', body, { raw: true }),
  exportUrl: (id, format) => `/api/transcriptions/${id}/export?format=${format}`,
  exportAllUrl: (format) => `/api/transcriptions/export?format=${format}`,
};

// Bounded local diagnostics. No prompts, chat text, reasoning text or API keys.
export const BUILD_VERSION = '0.5.1';
const KEY = 'save-original-minimal:run-log:v2';
const LIMIT = 20;
const copy = value => JSON.parse(JSON.stringify(value));

export function errorDetails(error) {
  const raw = typeof error === 'string' ? error : error?.message || String(error || 'Unknown error');
  const message = raw.replace(/Bearer\s+[^\s]+/gi, 'Bearer [redacted]')
    .replace(/([?&](?:key|api_key|token)=)[^\s&]+/gi, '$1[redacted]').slice(0, 2048);
  const code = error?.code || message.match(/PROHIBITED_CONTENT|CONTENT_FILTER|SAFETY|CHECKPOINT_UNAVAILABLE|REPLY_ASSEMBLY_MISMATCH|EMPTY_WRITER_BODY/)?.[0] || null;
  return { name: error?.name || 'Error', code, message };
}

export class RunLog {
  constructor() {
    this.records = [];
    try {
      const saved = JSON.parse(localStorage.getItem(KEY) || '[]');
      if (Array.isArray(saved)) this.records = saved.filter(x => x?.runId).slice(-LIMIT);
    } catch { /* local diagnostics must never prevent a reply */ }
  }
  create(generationType, chatId) {
    let hash = 2166136261;
    for (const c of String(chatId || '')) hash = Math.imul(hash ^ c.charCodeAt(0), 16777619);
    const record = {
      schemaVersion: 2, pluginVersion: BUILD_VERSION,
      runId: globalThis.crypto?.randomUUID?.() || `${Date.now()}-${Math.random().toString(16).slice(2)}`,
      started: Date.now(), startedAt: new Date().toISOString(),
      generationType, chatKey: (hash >>> 0).toString(16),
      lifecycle: 'running', phase: 'prepare', status: '准备生成', requests: [], pipelineErrors: [],
    };
    this.update(record);
    return record;
  }
  update(record) {
    const index = this.records.findIndex(x => x.runId === record.runId);
    if (index < 0) this.records.push(record); else this.records[index] = record;
    this.records = this.records.slice(-LIMIT);
    try { localStorage.setItem(KEY, JSON.stringify(this.records)); } catch { /* quota/private mode */ }
  }
  finish(record, lifecycle, status, error = null) {
    Object.assign(record, { lifecycle, status, finished: Date.now(), elapsedMs: Date.now() - record.started });
    if (error) record.error = errorDetails(error);
    this.update(record);
  }
  export() {
    const latest = this.records.at(-1);
    return copy({
      ...latest, schemaVersion: 2, pluginVersion: BUILD_VERSION,
      exportedAt: new Date().toISOString(), runs: this.records,
    });
  }
}

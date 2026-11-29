export const VERSION = '6.0.1';
export const CONFIG_KEY = 'save-native-v6';
export const DEFAULTS = Object.freeze({ enabled: true, autoMemory: false, keepRecentMessages: 6,
  memoryMaxTokens: 320, refreshAfterReplies: 12, minInputSavings: 256,
  minSourceTokens: 1536, maxSourceTokens: 6000, summaryOutputLimit: 512,
  paybackTurns: 3, outputCostWeight: 10, disableWorldInfo: false });
export const clone = value => value === undefined ? undefined : JSON.parse(JSON.stringify(value));
export function localStorageIfAvailable() { try { return globalThis.localStorage; } catch { return null; } }
export async function withDeadline(operation, timeoutMs, message = '辅助检查超时，使用原生提示') {
  let timer;
  try { return await Promise.race([Promise.resolve().then(operation), new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(message)), timeoutMs); })]); }
  finally { clearTimeout(timer); }
}
export const context = () => globalThis.SillyTavern?.getContext?.() ?? globalThis.window?.SillyTavern?.getContext?.();
export const marker = text => typeof text === 'string' && ['__NA_PLACEHOLDER__','NA_PLACEHOLDER'].includes(text.trim());
export function hash(text) {
  let a = 2166136261, b = 3339675911;
  for (const c of String(text)) { a = Math.imul(a ^ c.charCodeAt(0), 16777619); b = Math.imul(b ^ c.charCodeAt(0), 2246822519); }
  return `${(a >>> 0).toString(16)}${(b >>> 0).toString(16)}`;
}
export function chatKey(ctx) {
  const id = ctx?.getCurrentChatId?.() ?? ctx?.chatId;
  if (id === undefined || id === null || id === '') return null;
  return hash(JSON.stringify([ctx.groupId ?? '', ctx.characters?.[ctx.characterId]?.avatar ?? ctx.characterId ?? '', id]));
}
export function plainBody(message) {
  const text = typeof message?.mes === 'string' ? message.mes : '';
  const match = /^\s*<context>\s*\n?([\s\S]*)<\/context>\s*(?:<summary>[\s\S]*?<\/summary>)?\s*$/i.exec(text);
  return match && (message.extra?.save_native_writer === 1 || /<summary>/i.test(text)) ? match[1].trim() : text;
}
export function prefixHash(chat, through) {
  return hash(JSON.stringify(chat.slice(0, through + 1).map(m => [m.is_user ? 'user' : 'assistant', !!m.is_system, m.name ?? '', plainBody(m)])));
}
export function fingerprint(message) { return hash(JSON.stringify([message?.is_user ? 'user' : 'assistant', plainBody(message)])); }
export function configFor(ctx) {
  const saved = ctx?.extensionSettings?.[CONFIG_KEY] ?? {};
  const c = { ...DEFAULTS, ...saved };
  // Migrate once to the exact profile the user confirmed can send messages.
  // This is not a claim that either optional feature's HTTP 500 is diagnosed.
  if (saved.profileVersion !== VERSION) { c.autoMemory = false; c.disableWorldInfo = false; }
  c.profileVersion = VERSION;
  const bounded = (key, min, max) => { c[key] = Math.max(min, Math.min(max, Math.floor(Number(c[key]) || DEFAULTS[key]))); };
  bounded('keepRecentMessages', 4, 24); bounded('memoryMaxTokens', 128, 768); bounded('refreshAfterReplies', 8, 60);
  for (const k of ['enabled','autoMemory','disableWorldInfo']) c[k] = c[k] !== false;
  // Background limits are fixed; old untrusted settings cannot raise spending.
  for (const k of ['minInputSavings','minSourceTokens','maxSourceTokens','summaryOutputLimit','paybackTurns','outputCostWeight']) c[k] = DEFAULTS[k];
  return c;
}
export function errorInfo(error, status = null) {
  const raw = typeof error === 'string' ? error : error?.message;
  let message = typeof raw === 'string' && !/^(true|false|\[object Object\])$/.test(raw) ? raw : '接口未提供具体错误原因';
  message = message.replace(/Bearer\s+[^\s"']+/gi, 'Bearer [redacted]').replace(/([?&](?:key|api_key|token)=)[^\s&"']+/gi, '$1[redacted]').slice(0, 1500);
  return { name: error?.name ?? 'Error', message, ...(status ? { httpStatus: status } : {}) };
}
export class Journal {
  constructor(storage = localStorageIfAvailable()) {
    this.storage = storage; this.records = [];
    try { const saved = JSON.parse(storage?.getItem('save-v6:runs') || '[]'); this.records = Array.isArray(saved) ? saved.filter(r => r && typeof r === 'object' && Array.isArray(r.requests)).slice(-20) : []; } catch { /* optional diagnostics */ }
  }
  create(type, key) {
    const r = { pluginVersion: VERSION, runId: globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random()}`,
      started: Date.now(), startedAt: new Date().toISOString(), generationType: type, chatKey: key,
      lifecycle: 'running', requests: [], promptAudit: null };
    this.records.push(r); this.records = this.records.slice(-20); this.update(); return r;
  }
  update() { try { this.storage?.setItem('save-v6:runs', JSON.stringify(this.records)); } catch { /* never block a reply */ } }
  export() { return clone({ pluginVersion: VERSION, exportedAt: new Date().toISOString(), runs: this.records }); }
}
export class MemoryStore {
  constructor(storage = localStorageIfAvailable()) { this.storage = storage; this.ram = new Map(); }
  get(key) {
    if (!key) return null;
    if (this.ram.has(key)) return this.ram.get(key);
    try { const v = JSON.parse(this.storage?.getItem(`save-v6.0.1:memory:${key}`) || 'null'); this.ram.set(key, v); return v; } catch { return null; }
  }
  set(key, value) {
    if (!key) return false;
    this.ram.set(key, clone(value));
    try { this.storage?.setItem(`save-v6.0.1:memory:${key}`, JSON.stringify(value)); return true; } catch { return false; }
  }
  clear(key) { this.ram.delete(key); try { this.storage?.removeItem(`save-v6.0.1:memory:${key}`); } catch {} }
}
export function makeCounter(ctx) {
  const cache = new Map();
  const text = async value => {
    const s = typeof value === 'string' ? value : JSON.stringify(value ?? '');
    if (!cache.has(s)) cache.set(s, Promise.resolve().then(() => ctx.getTokenCountAsync?.(s)).then(n => {
      if (!Number.isFinite(n) || n < 0) throw new Error('当前酒馆未提供可靠的异步分词计数，本轮保留原生提示');
      return n;
    }));
    return await cache.get(s);
  };
  return { text, messages: async messages => {
    const values = await Promise.all(messages.map(async m => 4 + await text(m.content) + (m.name ? await text(m.name) : 0)
      + (m.reasoning ? await text(m.reasoning) : 0) + (m.tool_calls ? await text(m.tool_calls) : 0)));
    return 3 + values.reduce((a, b) => a + b, 0);
  } };
}

import { hash, errorInfo } from './core.js?save=6.0.1';
const number = v => typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : null;
export const payloadKey = data => Array.isArray(data?.messages) ? hash(JSON.stringify(data.messages)) : null;
export function usageOf(data) {
  const google = data?.usageMetadata ?? data?.usage_metadata;
  if (google) {
    const input = number(google.promptTokenCount ?? google.prompt_token_count);
    const visible = number(google.candidatesTokenCount ?? google.candidates_token_count);
    const thinking = number(google.thoughtsTokenCount ?? google.thoughts_token_count);
    const total = number(google.totalTokenCount ?? google.total_token_count);
    const output = visible !== null && thinking !== null ? visible + thinking : input !== null && total !== null ? total - input : null;
    return { source: 'provider-google', inputTokens: input, visibleOutputTokens: visible, thinkingTokens: thinking,
      outputTokensIncludingThinking: output, cachedInputTokens: number(google.cachedContentTokenCount ?? google.cached_content_token_count),
      totalTokens: total, complete: input !== null && output !== null };
  }
  const u = data?.usage;
  if (!u) return null;
  const input = number(u.prompt_tokens ?? u.input_tokens), output = number(u.completion_tokens ?? u.output_tokens);
  const thinking = number(u.completion_tokens_details?.reasoning_tokens ?? u.output_tokens_details?.reasoning_tokens);
  return { source: 'provider-usage', inputTokens: input, outputTokensIncludingThinking: output, thinkingTokens: thinking,
    visibleOutputTokens: output !== null && thinking !== null ? Math.max(0, output - thinking) : null,
    cachedInputTokens: number(u.prompt_tokens_details?.cached_tokens ?? u.input_tokens_details?.cached_tokens),
    totalTokens: number(u.total_tokens) ?? (input !== null && output !== null ? input + output : null),
    costUSD: number(u.cost ?? u.cost_details?.upstream_inference_cost), complete: input !== null && output !== null };
}
function observePacket(data, ticket) {
  const entry = ticket.entry;
  const usage = usageOf(data); if (usage) entry.usage = usage;
  if (data?.error) { entry.status = 'error'; entry.error = errorInfo(typeof data.error === 'object' || typeof data.error === 'string' ? data.error : null, entry.httpStatus); }
  const blocked = data?.promptFeedback?.blockReason;
  if (blocked) { entry.blockReason = blocked; entry.status = 'error'; entry.error = errorInfo(`接口拦截：${blocked}`, entry.httpStatus); }
  const finish = data?.choices?.[0]?.finish_reason ?? data?.candidates?.[0]?.finishReason;
  if (finish) entry.finishReason = finish;
  const text = data?.choices?.[0]?.delta?.content ?? data?.choices?.[0]?.message?.content;
  if ((typeof text === 'string' && text.trim()) || data?.candidates?.some(c => c.content?.parts?.some(p => !p.thought && p.text?.trim()))) entry.bodyTextSeen = true;
  ticket.onChange?.();
}
function combineSignals(signals) {
  const present = signals.filter(Boolean);
  if (present.length < 2) return { signal: present[0], clear() {} };
  const c = new AbortController(); const listeners = [];
  for (const signal of present) {
    const fn = () => c.abort(signal.reason); if (signal.aborted) fn(); else { signal.addEventListener('abort', fn, { once: true }); listeners.push([signal, fn]); }
  }
  return { signal: c.signal, clear() { for (const [s, fn] of listeners) s.removeEventListener('abort', fn); } };
}
export class Transport {
  constructor(onSave) { this.tickets = new Map(); this.onSave = onSave; this.enabled = true; }
  bind(data, entry, options = {}) {
    const key = payloadKey(data); if (!key) return null;
    const ticket = { entry, stream: !!data.stream, ...options }; this.tickets.set(key, ticket);
    if (this.tickets.size > 8) this.tickets.delete(this.tickets.keys().next().value);
    entry.model = String(data.model ?? 'unknown'); entry.source = String(data.chat_completion_source ?? 'unknown');
    entry.requestShape = { stream: !!data.stream, maxTokens: data.max_tokens ?? null, n: data.n ?? 1,
      reasoningEffort: data.reasoning_effort ?? null, includeReasoning: data.include_reasoning ?? null,
      messageCount: data.messages.length, toolCount: Array.isArray(data.tools) ? data.tools.length : 0 };
    return ticket;
  }
  install() {
    const original = globalThis.fetch; this.original = original;
    const self = this;
    this.wrapper = async function (...args) {
      const url = typeof args[0] === 'string' ? args[0] : args[0]?.url || String(args[0]);
      const isSave = self.enabled && /\/api\/(?:chats\/(?:group\/)?save|groupchats\/save)(?:[?#]|$)/.test(url);
      let ticket;
      if (self.enabled && /\/api\/backends\/chat-completions\/generate(?:[?#]|$)/.test(url) && typeof args[1]?.body === 'string') {
        try { const data = JSON.parse(args[1].body); const key = payloadKey(data); ticket = self.tickets.get(key); if (ticket) self.tickets.delete(key); } catch { /* not ours */ }
      }
      if (!ticket) {
        try { const response = await original.apply(globalThis, args); if (isSave) { try { self.onSave?.({ ok: response.ok, status: response.status }); } catch {} } return response; }
        catch (error) { if (isSave) { try { self.onSave?.({ ok: false, status: 'network' }); } catch {} } throw error; }
      }
      const joined = combineSignals([args[1]?.signal, ticket.signal]);
      const entry = ticket.entry; entry.started = Date.now(); entry.status = 'pending'; entry.actualFetches = (entry.actualFetches || 0) + 1;
      try {
        if (joined.signal?.aborted) throw joined.signal.reason || new DOMException('已停止请求', 'AbortError');
        const response = await original.apply(globalThis, [args[0], { ...args[1], ...(joined.signal ? { signal: joined.signal } : {}) }]);
        entry.httpStatus = response.status;
        if (!response.ok) { entry.status = 'error'; entry.error = errorInfo(null, response.status); }
        try { ticket.probe = self.inspect(response.clone(), ticket, joined.signal).catch(error => {
          if (entry.status !== 'error') entry.status = joined.signal?.aborted ? 'stopped' : 'unknown';
          entry.observationError = errorInfo(error);
        }).finally(() => { joined.clear(); entry.elapsedMs = Date.now() - entry.started; try { ticket.onChange?.(); } catch {} }); }
        catch (error) { joined.clear(); entry.status = response.ok ? 'unobserved' : 'error'; entry.observationError = errorInfo(error); }
        return response;
      } catch (error) {
        joined.clear(); entry.status = joined.signal?.aborted ? 'stopped' : 'error'; entry.error = errorInfo(error);
        entry.elapsedMs = Date.now() - entry.started; ticket.onChange?.(); throw error;
      }
    };
    globalThis.fetch = this.wrapper;
  }
  async inspect(response, ticket, signal) {
    const type = response.headers?.get('content-type') || '';
    // SillyTavern can proxy SSE as application/octet-stream. Native request
    // settings, rather than that proxy header alone, determine stream parsing.
    if ((type.includes('text/event-stream') || ticket.stream && !type.includes('json') && response.ok) && response.body) {
      const reader = response.body.getReader(); const decoder = new TextDecoder(); let pending = '';
      const line = text => { if (!text.startsWith('data:')) return; const raw = text.slice(5).trim(); if (!raw || raw === '[DONE]') return; try { observePacket(JSON.parse(raw), ticket); } catch { /* fragmented or non-JSON event */ } };
      try {
        for (;;) { const part = await reader.read(); if (part.done) break; pending += decoder.decode(part.value, { stream: true });
          const lines = pending.split(/\r?\n/); pending = lines.pop() || ''; for (const text of lines) line(text);
          if (pending.length > 262144) pending = ''; // bound diagnostics; never retain a conversation stream
        }
        if (pending) line(pending);
      } finally { reader.releaseLock(); }
    } else {
      const raw = await response.text();
      try { observePacket(JSON.parse(raw), ticket); }
      catch { if (!response.ok && raw.trim()) ticket.entry.error = errorInfo(raw, response.status); }
    }
    const e = ticket.entry;
    if (e.status === 'pending') e.status = signal?.aborted ? 'stopped' : 'complete';
    if (!e.usage) e.usageNote = '接口或酒馆未转发完整用量；未知不等于0，不能据此宣称省钱';
  }
  uninstall() { this.enabled = false; this.tickets.clear(); if (globalThis.fetch === this.wrapper) globalThis.fetch = this.original; }
}
export async function settleTicket(ticket, timeout = 1000) {
  if (!ticket?.probe) return;
  let timer; try { await Promise.race([ticket.probe, new Promise(resolve => { timer = setTimeout(resolve, timeout); })]); } finally { clearTimeout(timer); }
}

import { VERSION, clone, context, chatKey, configFor, hash, marker, plainBody, prefixHash, makeCounter, errorInfo, Journal, MemoryStore, withDeadline } from './core.js?save=6.0.1';
import { cleanLegacyPrompt } from './prompt.js?save=6.0.1';
import { compactPrompt, planMemory, validMemory, MEMORY_SYSTEM } from './memory.js?save=6.0.1';
import { Transport, settleTicket } from './transport.js?save=6.0.1';

const supported = type => ['normal','regenerate','swipe','continue'].includes(type || 'normal');
const oldRelay = messages => messages.some(m => m.role === 'system' && /^\s*You are a relay\./.test(String(m.content)));
export class Controller {
  constructor({ ctx = context, capture = null, config = null, journal = new Journal(), store = new MemoryStore(), raw = null } = {}) {
    this.ctx = ctx; this.capture = capture; this.config = config || configFor(ctx()); this.journal = journal; this.store = store; this.raw = raw;
    this.active = null; this.worker = null; this.listeners = []; this.replyCounts = new Map();
    this.transport = new Transport(result => {
      const r = this.active;
      if (r && r.chat === this.ctx()?.chat && r.key === chatKey(this.ctx())) { r.record.saveResult = result; this.journal.update(); }
    });
    this.status = 'Save 6.0：等待正常聊天';
  }
  report(text) { this.status = text; try { this.onStatus?.(text); } catch (error) { console.warn('[Save 6.0.1] 设置面板显示失败，正文继续原生生成', errorInfo(error)); } }
  isCurrent(run) { return run.chat === this.ctx()?.chat && run.key === chatKey(this.ctx()); }
  install() {
    this.transport.install(); const ctx = this.ctx();
    const on = (name, fn) => { const event = ctx.eventTypes?.[name]; if (!event) return;
      const failed = (error, args) => {
        // Only the extension's own background request may be rejected, so a
        // cancelled or unbounded summary can never be sent. Main events fail open.
        if (name === 'CHAT_COMPLETION_SETTINGS_READY' && this.worker && this.isMemoryPrompt(args[0]?.messages || [])) throw error;
        if (this.active) { this.active.record.auxiliaryError = errorInfo(error); this.active.passthrough = true; }
        this.report('辅助处理失败，本轮继续使用酒馆原生发送'); this.journal.update();
      };
      const bound = (...args) => { try { const value = fn.apply(this, args); return value?.then ? value.catch(error => failed(error, args)) : value; } catch (error) { return failed(error, args); } };
      ctx.eventSource.on(event, bound); this.listeners.push([event, bound]); };
    on('GENERATION_STARTED', this.started); on('CHAT_COMPLETION_PROMPT_READY', this.promptReady);
    on('CHAT_COMPLETION_SETTINGS_READY', this.settingsReady); on('MESSAGE_RECEIVED', this.received);
    on('GENERATION_ENDED', this.ended);
    on('GENERATION_STOPPED', function () { if (this.active) this.active.stopped = true; this.cancelWorker('已停止'); });
    on('CHAT_CHANGED', function () { this.cancelWorker('已切换聊天'); if (this.active) this.active.stopped = true; });
    on('WORLDINFO_SCAN_DONE', function (data) {
      if (!this.config.enabled || this.suspended || !this.config.disableWorldInfo || !data?.activated) return;
      if (typeof data.activated.entries?.clear === 'function') data.activated.entries.clear();
      else if (Array.isArray(data.activated.entries)) data.activated.entries.length = 0;
      data.activated.text = '';
      // Clearing the activated map alone reactivates constant entries on every
      // recursive scan. End this scan as well; otherwise native WI never exits.
      if (data.state) data.state.next = 0;
    });
  }
  setEnabled(value) { this.config.enabled = !!value; this.suspended = false; if (!value) this.cancelWorker('插件已关闭'); }
  deferToOtherPlugin(run) {
    this.suspended = true; this.cancelWorker('另一插件正在接管生成'); run.passthrough = true;
    run.record.compatibility = '检测到旧版中转接管；6.0.1 本页暂停，不中断对方和酒馆的发送';
    this.report('检测到旧版接管，6.0.1 已暂停；请关闭另一份 Save／Narrative Agent 后刷新'); this.journal.update();
  }
  started(type, _options, dryRun) {
    if (dryRun || !supported(type)) return;
    this.cancelWorker('开始新的正文生成');
    if (!this.config.enabled || this.suspended) return;
    const ctx = this.ctx();
    const key = chatKey(ctx);
    this.active = { chat: ctx.chat, key, type: type || 'normal', priorBody: ctx.chat.at(-1)?.mes,
      record: this.journal.create(type || 'normal', key), snapshot: null, counter: makeCounter(ctx), promptKey: null, message: null };
    this.report('正在由酒馆原生生成回复（无中转、无规划）');
  }
  async promptReady(data) {
    if (data.dryRun || !Array.isArray(data.chat) || this.worker && this.isMemoryPrompt(data.chat)) return;
    const run = this.active;
    if (!run || !this.config.enabled || this.suspended || run.passthrough || !this.isCurrent(run) || run.promptKey) return;
    if (oldRelay(data.chat)) { this.deferToOtherPlugin(run); return; }
    const ctx = this.ctx(); run.snapshot = this.capture?.take(ctx) ?? null;
    const original = cleanLegacyPrompt(data.chat, run.snapshot);
    try {
      const result = await withDeadline(() => compactPrompt(original, run.snapshot, this.config.autoMemory ? this.store.get(run.key) : null, ctx, this.config, run.counter), 1200);
      if (!this.isCurrent(run) || this.active !== run || run.stopped || !this.config.enabled || this.suspended) return;
      // Some supported ST versions return the original local array after the
      // event, ignoring reassignment of eventData.chat. Mutate that same array.
      if (result.messages !== data.chat) data.chat.splice(0, data.chat.length, ...result.messages);
      run.record.promptAudit = result.audit;
    } catch (error) {
      run.record.promptAudit = { usedMemory: false, reason: '计数或兼容性检查失败，保留原生提示', error: errorInfo(error) };
      if (original !== data.chat) data.chat.splice(0, data.chat.length, ...original);
    }
    run.promptKey = hash(JSON.stringify(data.chat)); this.journal.update();
  }
  isMemoryPrompt(messages) { return Array.isArray(messages) && messages.some(m => m?.role === 'system' && String(m.content).startsWith(MEMORY_SYSTEM)); }
  settingsReady(data) {
    if (!Array.isArray(data.messages)) return;
    const job = this.worker;
    if (job && this.isMemoryPrompt(data.messages)) {
      if (job.controller.signal.aborted || !this.isCurrent(job)) throw new Error('Save memory cancelled');
      data.max_tokens = this.config.summaryOutputLimit; data.n = 1; data.stream = false;
      // Only the native Google adapter is known to support this budget value.
      // Do not add an unsupported reasoning parameter to a compatible API.
      if (['makersuite','vertexai'].includes(data.chat_completion_source)) { data.reasoning_effort = 'min'; data.include_reasoning = false; }
      else if (Object.hasOwn(data, 'include_reasoning')) data.include_reasoning = false;
      if (Object.hasOwn(data, 'enable_web_search')) data.enable_web_search = false;
      if (Object.hasOwn(data, 'enable_web_search_native')) data.enable_web_search_native = false;
      for (const key of ['tools','tool_choice','json_schema','assistant_prefill']) delete data[key];
      job.ticket = this.transport.bind(data, job.entry, { signal: job.controller.signal, onChange: () => this.journal.update() });
      return;
    }
    const run = this.active;
    if (!run || !this.config.enabled || this.suspended || run.passthrough || !this.isCurrent(run)) return;
    if (oldRelay(data.messages)) {
      this.deferToOtherPlugin(run); return;
    }
    if (!run.promptKey || hash(JSON.stringify(data.messages)) !== run.promptKey || run.ticket) return;
    const entry = { label: 'native-reply', status: 'pending', usage: null };
    run.record.requests.push(entry); run.entry = entry;
    run.ticket = this.transport.bind(data, entry, { onChange: () => this.journal.update() }); this.journal.update();
  }
  received(index) {
    const run = this.active; if (!run || !this.isCurrent(run)) return;
    const message = this.ctx().chat[Number(index)]; if (message && !message.is_user && !message.is_system) run.message = message;
  }
  async ended() {
    const run = this.active; if (!run) return;
    // Native Generate can return before async extension callbacks. Each record
    // owns its chat and cannot overwrite a newer generation's state.
    await settleTicket(run.ticket);
    const current = this.isCurrent(run), message = run.message || (current ? this.ctx().chat.at(-1) : null);
    const received = !!(current && !message?.is_user && message?.mes?.trim() && !marker(message.mes)
      && !['error','stopped'].includes(run.entry?.status)
      && (run.message || run.entry?.status === 'complete' && run.entry?.bodyTextSeen));
    run.record.bodyRetained = received;
    run.record.lifecycle = run.stopped || !current ? 'stopped' : received ? 'complete' : run.entry?.status === 'error' ? 'error' : 'unknown';
    run.record.finished = Date.now(); run.record.elapsedMs = Date.now() - run.record.started;
    run.record.status = received ? '已收到原生回复' : run.stopped ? '已停止；正文由酒馆原生保留' : '本轮未确认收到正文，请查看酒馆接口错误';
    if (run.entry?.error) run.record.error = run.entry.error;
    if (this.active === run) { this.active = null; this.report(run.record.status); }
    this.journal.update();
    if (received && run.type === 'normal' && run.key) {
      const count = (this.replyCounts.get(run.key) ?? 0) + 1; this.replyCounts.set(run.key, count);
      const previous = this.store.get(run.key);
      const completed = count - (previous?.replyCount ?? 0);
      if (this.config.enabled && !this.suspended && this.config.autoMemory && completed >= this.config.refreshAfterReplies) {
        // Failed/unprofitable updates also wait another interval: no retry loop.
        this.replyCounts.set(run.key, 0);
        void this.refreshMemory(run).catch(error => { run.record.memoryError = errorInfo(error); this.journal.update(); });
      }
    }
  }
  cancelWorker(reason) {
    if (!this.worker) return;
    this.worker.reason = reason; this.worker.controller.abort(new Error(reason));
  }
  async refreshMemory(run) {
    if (this.worker || this.active || !this.config.enabled || this.suspended || !this.isCurrent(run) || !run.snapshot || !run.key) return false;
    const ctx = this.ctx(); const config = { ...this.config };
    let plan;
    try { plan = await withDeadline(() => planMemory(run.snapshot, this.store.get(run.key), ctx, config, run.counter), 3000, '记忆预算检查超时，本次不调用摘要接口'); }
    catch (error) { run.record.memorySkipped = errorInfo(error).message; this.journal.update(); return false; }
    if (!plan || this.active || !this.isCurrent(run) || !this.config.enabled || this.suspended) {
      run.record.memorySkipped = '没有达到保守收益门槛，不调用摘要模型'; this.journal.update(); return false;
    }
    const entry = { label: 'memory-update', status: 'pending', usage: null, budget: plan.estimate };
    const job = { chat: run.chat, key: run.key, controller: new AbortController(), entry, record: run.record, ticket: null };
    this.worker = job; run.record.requests.push(entry); this.journal.update(); this.report('正在按需更新短记忆；正常回复已保留');
    const timer = setTimeout(() => job.controller.abort(new Error('记忆更新超过45秒，已停止')), 45000);
    try {
      if (typeof ctx.generateRawData !== 'function' && !this.raw) throw new Error('当前酒馆缺少可限制预算的原始接口，跳过记忆更新');
      // The scoped settings hook caps only this request. Passing responseLength
      // to generateRawData temporarily mutates the global native reply limit.
      const operation = this.raw ? this.raw(plan.messages, job) : ctx.generateRawData({ prompt: clone(plan.messages), api: 'openai' });
      const aborted = new Promise((_, reject) => job.controller.signal.addEventListener('abort', () => reject(new Error(job.reason || 'Memory update cancelled')), { once: true }));
      const data = await Promise.race([operation, aborted]);
      await settleTicket(job.ticket);
      if (job.controller.signal.aborted || !this.isCurrent(job) || this.active || prefixHash(ctx.chat, plan.through) !== plan.prefixHash) throw new Error('对话已变化，旧记忆结果不写入');
      const text = data?.choices?.[0]?.message?.content ?? data?.responseContent?.parts?.filter(p => !p.thought).map(p => p.text || '').join('')
        ?? data?.candidates?.[0]?.content?.parts?.filter(p => !p.thought).map(p => p.text || '').join('');
      if (typeof text !== 'string' || !text.trim() || marker(text) || await run.counter.text(text) > config.memoryMaxTokens) throw new Error('记忆为空或超过长度上限，保留之前的记忆和全部原文');
      const saved = this.store.set(run.key, { schema: 1, summary: text.trim(), through: plan.through, prefixHash: plan.prefixHash,
        covered: plan.covered, updatedAt: new Date().toISOString(), replyCount: 0 });
      entry.status = 'complete'; entry.memoryTokensEstimate = await run.counter.text(text); entry.persisted = saved;
      this.report(saved ? '短记忆已更新；后续仍需通过输入长度检查才使用' : '短记忆已更新到本页，浏览器存储未确认');
      return true;
    } catch (error) {
      entry.status = job.controller.signal.aborted ? 'stopped' : 'error'; entry.error = errorInfo(error);
      if (!this.active && this.isCurrent(job)) this.report('本次记忆更新未采用，正常回复和原文保留');
      return false;
    } finally { clearTimeout(timer); await settleTicket(job.ticket, 100); if (this.worker === job) this.worker = null; this.journal.update(); }
  }
  exportLog() {
    const result = this.journal.export();
    for (const r of result.runs) {
      if (!Array.isArray(r.requests)) r.requests = [];
      r.observedModelRequests = r.requests.reduce((n, x) => n + (x.actualFetches || 0), 0);
      r.nativeRequestObserved = r.requests.some(x => x.label === 'native-reply' && x.actualFetches > 0);
      r.actualModelRequests = r.nativeRequestObserved ? r.observedModelRequests : null;
      r.usageComplete = r.nativeRequestObserved && r.requests.length > 0 && r.requests.every(x => x.usage?.complete);
      const sumKnown = key => r.requests.some(x => typeof x.usage?.[key] === 'number') ? r.requests.reduce((n, x) => n + (x.usage?.[key] ?? 0), 0) : null;
      r.knownInputTokens = sumKnown('inputTokens');
      r.knownOutputTokensIncludingThinking = sumKnown('outputTokensIncludingThinking');
      r.totalsNote = r.usageComplete ? '仅接口报告用量合计；实际收费仍以服务商账单为准' : '已知用量小计，不是完整账单；未知项不按0计费';
    }
    return result;
  }
}

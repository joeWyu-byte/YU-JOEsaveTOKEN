import { context, chatKey, CONFIG_KEY, VERSION, configFor, plainBody, hash } from './core.js?save=6.0.1';
import { installPromptCapture } from './prompt.js?save=6.0.1';
import { Controller } from './controller.js?save=6.0.1';
import { validMemory } from './memory.js?save=6.0.1';

async function bootstrap() {
  const ctx = context();
  if (!ctx?.eventSource || !ctx?.extensionSettings) throw new Error('Save 6.0 需要支持 Chat Completion 事件的酒馆版本');
  if (globalThis.Save6?.version) return;
  const config = configFor(ctx);
  let controller, capture, compatibility = '';
  try { capture = await installPromptCapture(() => config.enabled && !controller?.suspended, () => !!controller?.worker); }
  catch { compatibility = '当前酒馆未提供历史分组接口；正文继续原生生成，暂停历史压缩。'; }
  controller = new Controller({ capture, config }); controller.install();
  const panel = document.createElement('div'); panel.id = 'save6_settings'; panel.className = 'extension_container';
  panel.innerHTML = `<div class="inline-drawer"><div class="inline-drawer-toggle inline-drawer-header"><b>Save 6.0.1 · 发送修复版</b><div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div></div>
    <div class="inline-drawer-content">
      <label class="checkbox_label"><input id="save6_enabled" type="checkbox"><span>启用 Save 6.0</span></label>
      <label class="checkbox_label"><input id="save6_auto_memory" type="checkbox"><span>按需整理短记忆（暂默认关闭）</span></label>
      <label class="checkbox_label"><input id="save6_disable_wi" type="checkbox"><span>不向模型发送世界书（暂默认关闭）</span></label>
      <p>本修复版默认只开主开关，沿用你已确认能正常发送的组合。后两项的 500 兼容问题仍需失败记录定位；暂时保持关闭。</p>
      <p>主开关单独开启时不压缩历史。开启短记忆后，至少每 12 次成功回复才检查一次是否值得整理；不划算就跳过。关闭短记忆也会停止使用缓存摘要。</p>
      <p>角色、预设、正文的思考与采样设置由酒馆控制。输入数量显示真实请求，不再用 30 token 的占位请求代表整轮费用。</p>
      <p id="save6_compatibility"></p><p id="save6_status" role="status"></p><p id="save6_stats"></p>
      <div class="save6_buttons"><button id="save6_export" class="menu_button">导出最近 20 次执行记录</button><button id="save6_clear_memory" class="menu_button">清除当前聊天的短记忆</button></div>
      <small>本地分词是估算，接口未报告的用量显示“未知”。是否省钱以服务商账单和相同对话的对照结果为准。完整聊天原文保留。</small>
    </div></div>`;
  const host = document.querySelector('#extensions_settings2') || document.querySelector('#extensions_settings');
  if (host) host.append(panel);
  const saveConfig = () => { const current = context(); current.extensionSettings[CONFIG_KEY] = { ...config }; current.saveSettingsDebounced?.(); };
  for (const [id, key] of [['save6_enabled','enabled'],['save6_auto_memory','autoMemory'],['save6_disable_wi','disableWorldInfo']]) {
    const input = panel.querySelector(`#${id}`); input.checked = config[key];
    input.addEventListener('change', () => { if (key === 'enabled') controller.setEnabled(input.checked); else config[key] = input.checked;
      if (key === 'autoMemory' && !input.checked) controller.cancelWorker('已关闭记忆更新'); saveConfig(); render(); });
  }
  const render = () => {
    panel.querySelector('#save6_status').textContent = config.enabled ? controller.status : 'Save 6.0 已关闭，使用酒馆原生聊天';
    panel.querySelector('#save6_compatibility').textContent = compatibility;
    const r = controller.exportLog().runs.at(-1), memory = controller.store.get(chatKey(context()));
    const audit = r?.promptAudit;
    panel.querySelector('#save6_stats').textContent = `${validMemory(memory, context()) ? '当前有可用短记忆。' : '当前没有可用短记忆。'}${r ? r.actualModelRequests === null ? '最近一轮请求未完整捕获。' : `最近一轮记录到 ${r.actualModelRequests} 次请求。` : ''}${audit?.usedMemory ? `本地估算少发 ${audit.savedInputTokensEstimate} 个输入 token。` : ''}${r?.usageComplete ? `接口报告输入 ${r.knownInputTokens}，输出（含思考）${r.knownOutputTokensIncludingThinking}。` : r ? '完整用量未知，请以服务商账单为准。' : ''}`;
  };
  controller.onStatus = render;
  panel.querySelector('#save6_export').addEventListener('click', () => {
    const url = URL.createObjectURL(new Blob([JSON.stringify(controller.exportLog(), null, 2)], { type: 'application/json' }));
    const a = document.createElement('a'); a.href = url; a.download = `save6-run-log-${new Date().toISOString().slice(0,10)}.json`; a.click(); setTimeout(() => URL.revokeObjectURL(url), 30000);
  });
  panel.querySelector('#save6_clear_memory').addEventListener('click', () => { controller.cancelWorker('已清除短记忆'); controller.store.clear(chatKey(context())); controller.report('已清除当前聊天的短记忆，聊天原文保留'); });
  // Display-only compatibility for old Save replies. No edits to raw messages,
  // native reasoning, swipes, or another extension's display_text metadata.
  const renderedLegacy = new WeakMap();
  const hideLegacyFooters = () => {
    const current = context(); if (!config.enabled || typeof current?.messageFormatting !== 'function') return;
    for (const el of document.querySelectorAll('#chat .mes[mesid]')) {
      const index = Number(el.getAttribute('mesid')), message = current.chat[index];
      if (!message || message.is_user || message.is_system) continue;
      const body = plainBody(message); if (body === message.mes) continue;
      const target = el.querySelector('.mes_text'); if (!target) continue;
      const stamp = hash(message.mes);
      if (renderedLegacy.get(target) === stamp) continue;
      // A renderer/decoration extension can alter this DOM after formatting.
      // Reapplying because its HTML differs creates an observer feedback loop.
      renderedLegacy.set(target, stamp);
      try { target.innerHTML = current.messageFormatting(body, message.name, false, false, index); }
      catch (error) { console.warn('[Save 6.0.1] 旧回复显示处理已跳过', error); }
    }
  };
  let queued = null;
  const observer = new MutationObserver(() => { if (queued === null) queued = setTimeout(() => { queued = null; try { hideLegacyFooters(); } catch {} }, 16); });
  const chatElement = document.querySelector('#chat'); if (chatElement) observer.observe(chatElement, { childList: true, subtree: true });
  const changed = () => { render(); hideLegacyFooters(); };
  ctx.eventSource.on(ctx.eventTypes.CHAT_CHANGED, changed);
  globalThis.Save6 = { version: VERSION, controller, getLog: () => controller.exportLog(), dispose() {
    observer.disconnect(); clearTimeout(queued); controller.cancelWorker('插件卸载'); controller.transport.uninstall(); capture?.uninstall();
    for (const [event, fn] of controller.listeners) ctx.eventSource.removeListener(event, fn);
    ctx.eventSource.removeListener(ctx.eventTypes.CHAT_CHANGED, changed); panel.remove(); delete globalThis.Save6;
  } };
  render(); hideLegacyFooters();
}

const ready = () => bootstrap().catch(error => { console.error('[Save 6.0]', error); globalThis.toastr?.error('Save 6.0 初始化失败，请查看控制台；酒馆原生生成仍可使用。'); });
if (globalThis.jQuery) globalThis.jQuery(ready); else if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', ready, { once: true }); else void ready();

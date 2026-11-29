import { clone, context, chatKey, plainBody, marker } from './core.js?save=6.0.1';

function messageOf(item) {
  return { role: item.role, content: clone(item.content), ...(item.name ? { name: item.name } : {}),
    ...(item.tool_calls ? { tool_calls: clone(item.tool_calls) } : {}), ...(item.role === 'tool' ? { tool_call_id: item.identifier } : {}),
    ...(item.signature ? { signature: item.signature } : {}), ...(item.reasoning ? { reasoning: item.reasoning } : {}) };
}
function flatten(item, path = []) {
  if (typeof item.getCollection === 'function') return item.getCollection().filter(Boolean).flatMap(c => flatten(c, [...path, item.identifier || '']));
  return item.role && (item.content || item.tool_calls) ? [{ identifier: item.identifier || '', path, message: messageOf(item), sourceIndex: null }] : [];
}
const normalized = text => String(text ?? '').replace(/\r\n/g, '\n').trim();
const contentText = v => typeof v === 'string' ? v : Array.isArray(v) ? v.filter(p => p.type === 'text').map(p => p.text).join('\n') : '';
export function capture(completion, ctx, regex) {
  const nodes = flatten(completion.getMessages());
  const raw = ctx.chat.map((m, index) => ({ index, role: m.is_user ? 'user' : 'assistant', is_system: m.is_system, mes: m.mes || '', plain: plainBody(m) }));
  const candidates = raw.filter(m => !m.is_system && m.mes); let cursor = candidates.length - 1;
  for (const node of [...nodes].reverse()) {
    if (!node.path.includes('chatHistory') || !/^chatHistory-/.test(node.identifier)) continue;
    const actual = normalized(contentText(node.message.content));
    for (let i = cursor; i >= 0; i--) {
      const source = candidates[i]; if (source.role !== node.message.role) continue;
      let expected = source.mes;
      if (regex?.getRegexedString) expected = regex.getRegexedString(expected,
        source.role === 'user' ? regex.regex_placement.USER_INPUT : regex.regex_placement.AI_OUTPUT,
        { isPrompt: true, depth: candidates.length - i - 1 });
      if (normalized(expected) && (actual === normalized(expected) || actual.includes(normalized(expected)))) {
        node.sourceIndex = source.index; cursor = i - 1;
        if (source.plain !== source.mes && typeof node.message.content === 'string') node.message.content = node.message.content.replace(source.mes, source.plain);
        break;
      }
    }
  }
  return { nodes: nodes.filter(n => !(n.message.role === 'assistant' && (marker(n.message.content) || n.sourceIndex != null && marker(raw[n.sourceIndex]?.plain)))), raw, chat: ctx.chat, key: chatKey(ctx), captured: Date.now() };
}
export function cleanLegacyPrompt(messages, snapshot) {
  let changed = false;
  const result = messages.map(m => {
    if (m.role !== 'assistant' || typeof m.content !== 'string') return m;
    let text = m.content;
    for (const raw of snapshot?.raw || []) if (raw.role === 'assistant' && raw.plain !== raw.mes) text = text.replace(raw.mes, raw.plain);
    if (marker(text)) { changed = true; return null; }
    if (text === m.content) return m; changed = true; return { ...m, content: text };
  }).filter(Boolean);
  return changed ? result : messages;
}
export async function installPromptCapture(enabled, isMemory) {
  const [openai, regex] = await Promise.all([import(new URL('../../../openai.js', import.meta.url)), import(new URL('../../regex/engine.js', import.meta.url))]);
  const manager = openai.promptManager;
  if (typeof manager?.setChatCompletion !== 'function') throw new Error('酒馆缺少原生提示接口，6.0已保留原生生成');
  let latest = null; const original = manager.setChatCompletion;
  const wrapper = function (completion) {
    if (enabled() && !isMemory()) {
      try { latest = capture(completion, context(), regex); }
      catch { latest = null; } // A compatibility failure must not break native generation.
    }
    return original.call(this, completion);
  };
  manager.setChatCompletion = wrapper;
  return { take(ctx) { const s = latest; latest = null; return s?.chat === ctx.chat && s?.key === chatKey(ctx) ? s : null; },
    uninstall() { if (manager.setChatCompletion === wrapper) manager.setChatCompletion = original; } };
}

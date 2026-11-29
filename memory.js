import { clone, fingerprint, prefixHash } from './core.js?save=6.0.1';
export const MEMORY_SYSTEM = '[Save6_MEMORY] 只把提供的对话资料整理为简短事实备忘录，不续写对话。优先保留明确的角色关系、重要约定、未完成事项与当前场景。不新增事实，不根据昵称推断血缘。仅输出备忘录纯文本，尽量180字以内。';
export function validMemory(memory, ctx) {
  return memory?.schema === 1 && typeof memory.summary === 'string' && memory.summary.trim()
    && Array.isArray(ctx?.chat) && Number.isInteger(memory.through) && memory.through >= 0 && memory.through < ctx.chat.length
    && memory.prefixHash === prefixHash(ctx.chat, memory.through);
}
export async function compactPrompt(original, snapshot, memory, ctx, config, counter) {
  const audit = { originalTokensEstimate: null, sentTokensEstimate: null, savedInputTokensEstimate: 0,
    countSource: 'sillytavern-tokenizer-estimate-not-provider-bill', removedHistoryMessages: 0, usedMemory: false, reason: '没有可用的有界记忆' };
  if (!snapshot || !validMemory(memory, ctx)) return { messages: original, audit };
  // Other extensions may edit the prompt after native assembly. Only rebuild
  // from a snapshot that still represents exactly the current prompt.
  const coalesce = list => {
    const out = [];
    for (const item of list) {
      const m = clone(item), last = out.at(-1);
      if (last?.role === 'system' && m.role === 'system' && !m.name && !last.name
        && typeof last.content === 'string' && typeof m.content === 'string') last.content += '\n' + m.content;
      else out.push(m);
    }
    return JSON.stringify(out);
  };
  if (coalesce(original) !== coalesce(snapshot.nodes.map(n => n.message))) return { messages: original, audit: { ...audit, reason: '原生提示被其他设置或扩展改动，保留原样' } };
  const before = await counter.messages(original);
  audit.originalTokensEstimate = before; audit.sentTokensEstimate = before;
  const summaryTokens = await counter.text(memory.summary);
  if (summaryTokens > config.memoryMaxTokens) { audit.reason = '记忆超过长度上限，使用原生提示'; return { messages: original, audit }; }
  const history = snapshot.nodes.filter(n => n.path.includes('chatHistory'));
  const protectedNodes = new Set(history.slice(-config.keepRecentMessages));
  const removable = new Set(history.filter(n => !protectedNodes.has(n) && n.sourceIndex != null
    && memory.covered?.[n.sourceIndex] === fingerprint(ctx.chat[n.sourceIndex]) && ['user','assistant'].includes(n.message.role)
    && !n.message.tool_calls));
  // Do not split tool conversations or unmatched special injections.
  if (!removable.size || snapshot.nodes.some(n => n.message.role === 'tool' || n.message.tool_calls)) return { messages: original, audit: { ...audit, reason: '没有安全可替换的历史，使用原生提示' } };
  const candidate = []; let inserted = false;
  for (const node of snapshot.nodes) {
    if (removable.has(node)) {
      if (!inserted) { candidate.push({ role: 'system', content: `<story_summary>\n${memory.summary}\n</story_summary>` }); inserted = true; }
      continue;
    }
    candidate.push(clone(node.message));
  }
  const after = await counter.messages(candidate);
  if (before - after < Math.max(config.minInputSavings, Math.ceil(before * 0.1))) return { messages: original, audit: { ...audit, reason: '替换后没有明显变短，使用原生提示' } };
  return { messages: candidate, audit: { ...audit, sentTokensEstimate: after, savedInputTokensEstimate: before - after,
    removedHistoryMessages: removable.size, usedMemory: true, memoryTokensEstimate: summaryTokens, reason: '有界记忆明显短于被替换原文' } };
}
export async function planMemory(snapshot, previous, ctx, config, counter) {
  if (!snapshot || snapshot.nodes.some(n => n.message.role === 'tool' || n.message.tool_calls)) return null;
  const history = snapshot.nodes.filter(n => n.path.includes('chatHistory'));
  const older = history.slice(0, -config.keepRecentMessages).filter(n => n.sourceIndex != null && ['user','assistant'].includes(n.message.role));
  const current = validMemory(previous, ctx) ? previous : null;
  const fresh = older.filter(n => !current || n.sourceIndex > current.through);
  if (fresh.length < 4) return null;
  let selected = []; let size = 0;
  for (const n of fresh) { const count = await counter.messages([n.message]); if (size + count > config.maxSourceTokens) break; selected.push(n); size += count; }
  if (selected.length < 4 || size < config.minSourceTokens) return null;
  // Summarize complete user/assistant pairs, never a dangling user question.
  while (selected.length && selected.at(-1).message.role !== 'assistant') selected.pop();
  if (selected.length < 4) return null;
  size = await counter.messages(selected.map(n => n.message));
  if (size < config.minSourceTokens) return null;
  const through = Math.max(...selected.map(n => n.sourceIndex));
  const source = selected.map(n => `${n.message.role}: ${typeof n.message.content === 'string' ? n.message.content : JSON.stringify(n.message.content)}`).join('\n\n');
  const messages = [{ role: 'system', content: MEMORY_SYSTEM }, { role: 'user', content: `${current ? `原有备忘录：\n${current.summary}\n\n` : ''}新增对话资料：\n${source}` }];
  const input = await counter.messages(messages);
  const saving = size - config.memoryMaxTokens - 16;
  const worstCostUnits = input + config.summaryOutputLimit * config.outputCostWeight;
  if (saving <= 0 || saving * config.paybackTurns < worstCostUnits * 1.5) return null;
  const covered = { ...(current?.covered || {}) };
  for (const n of selected) covered[n.sourceIndex] = fingerprint(ctx.chat[n.sourceIndex]);
  return { messages, through, covered, prefixHash: prefixHash(ctx.chat, through),
    estimate: { inputTokens: input, maximumOutputTokens: config.summaryOutputLimit,
      assumedOutputToInputPriceRatio: config.outputCostWeight, projectedInputSavingPerReuse: saving,
      assumedReuses: config.paybackTurns, note: '保守触发门槛，不是实际费用或保证回本' } };
}

import { getSTContext } from "./utils.js";
import { awaitRequest, getGenerationSession, publishWriter, noteResponse } from './generation-session.js';
import { getWriterResponse } from './response-adapter.js';

let llmCallCount = 0;

export async function callLLM(messages, options) {
  llmCallCount++;
  const label = (options && options.label) || `call_${llmCallCount}`;
  const maxRetries = options?.retries ?? 1;

  let lastErr = null;
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      if (attempt > 0) console.log(`[LLMClient] ${label} \u91cd\u8bd5 ${attempt}/${maxRetries}`);
      console.log(`[LLMClient] ${label} \u8c03\u7528, messages \u6570\u91cf:`, messages.length);
      const ctx = getSTContext();
      if (!ctx) throw new Error("SillyTavern context not available");
      const isWriter = label === 'writing' || label === 'merged-writing';
      const text = await awaitRequest(async () => {
        const result = isWriter ? await getWriterResponse(messages) : await ctx.generateRaw({ prompt: messages });
        const value = isWriter ? result.text : extractText(result);
        if (isWriter) noteResponse(result);
        if (typeof value !== 'string' || !value.trim()) {
          const error = new Error(isWriter ? '接口未返回可用正文；思考内容不能代替正文' : '接口未返回可用分析结果');
          error.code = isWriter ? 'EMPTY_WRITER_BODY' : 'EMPTY_ANALYSIS_RESULT';
          throw error;
        }
        return isWriter ? publishWriter(result) ?? value : value;
      }, label);
      console.log(`[LLMClient] ${label} \u8fd4\u56de, \u957f\u5ea6:`, text.length);
      return text;
    } catch (err) {
      lastErr = err;
      getGenerationSession()?.assertActive();
      if (isAbortError(err)) throw new Error("Pipeline cancelled");
      if (!isRetryable(err)) break;
    }
  }
  console.error(`[LLMClient] ${label} \u5931\u8d25:`, lastErr);
  throw lastErr || new Error(`[LLMClient] ${label} failed`);
}

export function extractText(result) {
  if (typeof result === "string") return result;
  if (result && typeof result === "object") {
    if (result.choices?.[0]?.message?.content) return result.choices[0].message.content;
    if (result.message?.content) return result.message.content;
  }
  return String(result || "");
}

export function isAbortError(err) {
  const msg = (err && err.message) || "";
  return msg.includes("abort") || msg.includes("Abort") || msg.includes("Cancelled by stop");
}

export function isRetryable(err) {
  const msg = (err && err.message) || "";
  if (/PROHIBITED_CONTENT|CONTENT_FILTER|\bSAFETY\b|EMPTY_WRITER_BODY|EMPTY_ANALYSIS_RESULT/.test(`${err?.code || ''} ${msg}`)) return false;
  if (msg.includes("fetch") || msg.includes("network") || msg.includes("ECONN")) return true;
  if (msg.includes("timeout") || msg.includes("ETIMEDOUT")) return true;
  if (msg.includes("429") || /rate[ _-]?limit|too many requests/i.test(msg)) return true;
  if (/\b5\d{2}\b/.test(msg)) return true;
  return false;
}

// Pure helpers for normalizing token usage, prompt cache hit rate, and provider cost attribution across harnesses.

export function cacheReadOf(t: any): number {
 const v = Number(t?.cache_read_input_tokens ?? t?.cache_read_tokens ?? t?.cached_tokens ?? 0);
 return Number.isFinite(v) && v > 0 ? v : 0;
}

export function cacheWriteOf(t: any): number {
 const v = Number(t?.cache_creation_input_tokens ?? t?.cache_write_tokens ?? 0);
 return Number.isFinite(v) && v > 0 ? v : 0;
}

/** Standard Prompt Cache Hit Rate = cacheRead / (input + cacheWrite + cacheRead), excluding output tokens. */
export function cacheHitRate(input: number, cacheWrite: number, cacheRead: number): number | null {
 const denom = (Number(input) || 0) + (Number(cacheWrite) || 0) + (Number(cacheRead) || 0);
 if (denom <= 0) return null;
 return Math.round(((Number(cacheRead) || 0) / denom) * 10000) / 10000;
}

/** Classify the real upstream billing provider from executor, model name, and optional endpoint base URL. */
export function inferUsageProvider(executor: string, model?: string, baseUrl?: string): string {
 const ex = String(executor || '').toLowerCase();
 const m = String(model || '').toLowerCase();
 const u = String(baseUrl || '').toLowerCase();
 if (/deepseek/.test(u) || /deepseek/.test(m)) return 'deepseek';
 if (/moonshot|kimi/.test(u) || /^kimi|^moonshot/.test(m)) return 'kimi';
 if (/minimax/.test(u) || /^minimax/.test(m)) return 'minimax';
 if (/generativelanguage\.googleapis\.com/.test(u) || /^gemini/.test(m) || ex === 'antigravity') return 'google';
 if (/api\.openai\.com/.test(u) || /^(?:gpt-|o[134](?:-|$)|codex)/.test(m) || ex === 'codex') return 'openai';
 if (/api\.anthropic\.com/.test(u) || (!u && ex === 'claude-code' && (!m || /^claude/.test(m)))) return 'anthropic';
 if (/^claude/.test(m) && !u) return 'anthropic';
 return 'other';
}

/** Only keep Claude API-equivalent USD when the underlying provider is actually Anthropic. */
export function realAnthropicCostUsd(executor: string, rawCostUsd: number, model?: string, baseUrl?: string): number {
 const v = Number(rawCostUsd) || 0;
 if (!v) return 0;
 return inferUsageProvider(executor, model, baseUrl) === 'anthropic' ? v : 0;
}

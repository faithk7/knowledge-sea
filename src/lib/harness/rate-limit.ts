export class ProviderRateLimit extends Error {
  constructor(readonly retryAfterMs: number | null, readonly publishStarted = false) {
    super("模型服务限流（429）");
  }
}

export function retryAfterMs(value: string | null): number | null {
  if (!value) return null;
  const hint = value.trim();
  const delay = /^\d+$/.test(hint) ? Number(hint) * 1000
    : /^[A-Za-z]{3}, .* GMT$/.test(hint) ? Date.parse(hint) - Date.now() : NaN;
  return Number.isFinite(delay) && delay > 0 ? Math.min(delay, 86_400_000) : null;
}

// Inspect failed provider calls only. Research output can itself discuss HTTP failures.
export function providerFailure(diagnostic: string, { status, header = null, publishStarted = false }: {
  status?: number; header?: string | null; publishStarted?: boolean;
} = {}) {
  if (/insufficient[_ -](user[_ -])?(quota|balance)|quota[_-](exceeded|exhausted)|billing_hard_limit_reached|exceeded your current quota|余额不足|额度已耗尽|用户额度不足/i.test(diagnostic)) {
    return Object.assign(new Error("模型服务额度已用尽，请检查账户余额或配额"), { retryable: false });
  }
  const limited = status !== undefined ? status === 429
    : /\b429\b|rate[_ -]?limit|too many requests|请求过于频繁|请求频率超限|触发限流/i.test(diagnostic);
  if (!limited) return;
  const hint = /retry[-_ ]?after(ms)?["']?\s*[:=]\s*["']?(\d+\b|[a-z]{3}, [^\r\n"]{1,40} GMT)/i.exec(diagnostic);
  const ms = hint?.[1] ? Number(hint[2]) : 0;
  const delay = ms > 0 ? Math.min(ms, 86_400_000) : retryAfterMs(hint?.[2] ?? null);
  return new ProviderRateLimit(retryAfterMs(header) ?? delay, publishStarted);
}

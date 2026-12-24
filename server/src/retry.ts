export function backoffMs(attempt: number, baseMs: number, capMs: number, random = Math.random): number {
  const ceiling = Math.min(capMs, baseMs * 4 ** (attempt - 1));
  return Math.round(ceiling / 2 + (ceiling / 2) * random());
}

export function parseRetryAfter(header: string | undefined, now = Date.now()): number | null {
  if (!header) return null;
  const value = header.trim();
  if (/^\d+$/.test(value)) return Number(value) * 1000;
  const date = Date.parse(value);
  return Number.isNaN(date) ? null : Math.max(0, date - now);
}

export function retryDelayMs(attempt: number, retryAfterMs: number | null, baseMs: number, capMs: number): number {
  return Math.max(backoffMs(attempt, baseMs, capMs), Math.min(retryAfterMs ?? 0, capMs));
}

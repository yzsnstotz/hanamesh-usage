import { createHash } from 'node:crypto';

export const computeTokenFields = [
  'inputTokens', 'cacheWriteTokens', 'cacheWrite5mTokens', 'cacheWrite1hTokens',
  'cacheReadTokens', 'outputTokens', 'reasoningTokens',
] as const;
type TokenField = typeof computeTokenFields[number];
export type ComputeTokens = Record<TokenField, number | null>;
/** `promptTokens` is a property of one request, not a bucket: it is never divided across plugins or summed. */
export type ComputeUsage = ComputeTokens & { provider: string; model: string; calls: number; totalTokens?: number | null; promptTokens?: number | null };
export type ComputeChannel = 'dsh' | 'claude' | 'codex' | 'antigravity';

const routeToken = /^[A-Za-z0-9][A-Za-z0-9_.:@+-]*(?:\/[A-Za-z0-9][A-Za-z0-9_.:@+-]*)*$/;
const providerToken = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,63}$/;
const privateToken = /(?:^sk[-_]|^bearer[.:-]|(?:^|[/])sk[-_]|ghp_|github_pat_|xox[baprs]-|secret|password|api.?key|private.?key)/i;

export function computeRouteId(value: unknown, maxLength: number): value is string {
  return typeof value === 'string' && value.length <= maxLength
    && (maxLength === 64 ? providerToken : routeToken).test(value) && !privateToken.test(value);
}

export function tokenCount(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

export function computeKey(...identity: (number | string)[]): string {
  return createHash('sha256').update(JSON.stringify(identity)).digest('hex');
}

/** Never add partial counts or merge different model tariffs. */
export function sumComputeUsage(calls: readonly ComputeUsage[]): ComputeUsage | null {
  const first = calls[0];
  if (!first || !computeRouteId(first.provider, 64) || !computeRouteId(first.model, 128)
    || calls.some(call => call.provider !== first.provider || call.model !== first.model)) return null;
  const total = { ...first, calls: calls.length };
  for (const field of computeTokenFields) {
    let sum: number | null = 0;
    for (const call of calls) {
      const value = tokenCount(call[field]);
      sum = sum === null || value === null ? null : tokenCount(sum + value);
    }
    total[field] = sum;
  }
  let exactTotal: number | null = 0;
  for (const call of calls) {
    const value = call.totalTokens ?? computeTokenTotal(call);
    exactTotal = exactTotal === null || value === null ? null : tokenCount(exactTotal + value);
  }
  total.totalTokens = exactTotal;
  total.promptTokens = minimumPromptTokens(calls);
  return total.inputTokens === null || total.outputTokens === null ? null : total;
}

/** One request's prompt length: its uncached input + cache read + cache write (C-USAGE 0.38 `compute.promptTokens`).
 * Unknown when any part is unreported; never filled with zero. */
export function requestPromptTokens(call: ComputeTokens): number | null {
  const {inputTokens, cacheReadTokens, cacheWriteTokens} = call;
  if (tokenCount(inputTokens) === null || tokenCount(cacheReadTokens) === null || tokenCount(cacheWriteTokens) === null) return null;
  return tokenCount(Number(inputTokens) + Number(cacheReadTokens) + Number(cacheWriteTokens));
}

/** Orchestration 12-13 (never over-count): the smallest single-request prompt among the event's requests, so a long-context
 * tier applies only when every counted request crossed it. Unknown for any request means the event omits it. */
function minimumPromptTokens(calls: readonly ComputeUsage[]): number | null {
  let minimum: number | null = null;
  for (const call of calls) {
    const value = requestPromptTokens(call);
    if (value === null) return null;
    minimum = minimum === null ? value : Math.min(minimum, value);
  }
  return minimum;
}

/** Integer shares conserve tokens. A stable plugin order decides indivisible remainders. */
export function splitComputeUsage(usage: ComputeUsage, hanaRefs: readonly string[]) {
  const targets = [...new Set(hanaRefs)].sort();
  return targets.map((hanaRef, index) => {
    const share = (count: number) => Math.floor(count / targets.length) + Number(index < count % targets.length);
    const compute = { ...usage };
    for (const field of computeTokenFields) {
      const value = usage[field];
      compute[field] = value === null ? null : share(value);
    }
    if (usage.cacheWrite5mTokens !== null && usage.cacheWrite1hTokens !== null
      && usage.cacheWriteTokens === usage.cacheWrite5mTokens + usage.cacheWrite1hTokens) {
      compute.cacheWriteTokens = share(usage.cacheWrite5mTokens) + share(usage.cacheWrite1hTokens);
    }
    if (usage.reasoningTokens !== null && usage.outputTokens !== null && usage.reasoningTokens <= usage.outputTokens) {
      compute.outputTokens = share(usage.reasoningTokens) + share(usage.outputTokens - usage.reasoningTokens);
    }
    compute.totalTokens = computeTokenTotal(compute) ?? (usage.totalTokens == null ? null : share(usage.totalTokens));
    return { hanaRef, compute };
  });
}

/** Reasoning and cache lifetimes are subdivisions of buckets already counted here. */
export function computeTokenTotal(usage: ComputeTokens): number | null {
  const counts = [usage.inputTokens, usage.cacheWriteTokens, usage.cacheReadTokens, usage.outputTokens];
  if (counts.some(value => value === null)) return null;
  return tokenCount(counts.reduce<number>((sum, count) => sum + (count ?? 0), 0));
}

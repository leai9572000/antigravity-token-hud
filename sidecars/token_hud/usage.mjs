/**
 * Local usage accounting for the Token HUD.
 *
 * Antigravity's Gemini quota is consumed in proportion to the cost of the
 * tokens. This module turns local PLANNER_RESPONSE rows into API-price USD
 * estimates, then compares the device's own cost with the official weekly
 * quota reading. Everything here is pure: no file or network access.
 *
 * The weekly quota has no published dollar value. We derive it from the
 * current cycle's local cost and the official used fraction:
 *
 *   weeklyCapUsd ~= localCostSinceCycleStart / (1 - remainingFraction)
 *
 * The cycle start is the official weekly reset time minus seven days. When the
 * reset time moves (the weekly quota refreshed), the local sum only includes
 * calls after the new cycle start, so the counters recalculate automatically.
 */

export const WEEK_MS = 7 * 24 * 60 * 60 * 1000;
export const MIN_CAP_USED = 0.01;
export const ROUGH_CAP_USED = 0.05;

const PT0 = (date) => Date.parse(`${date}T08:00:00Z`);

// USD per million tokens. Prices follow the public standard API price lists
// used by Antigravity's quota accounting. Sources: Google AI Studio pricing
// and Anthropic pricing (checked 2026-12-22).
const P_NE = [[Infinity, { in: 3, cache: 0.15, out: 15 }]];
const P_CA = [
  [PT0('2026-12-01'), { in: 2, cache: 0.1, out: 10 }],
  [Infinity, { in: 4, cache: 0.2, out: 20 }],
];
const P_H = [[Infinity, { in: 1.5, cache: 0.075, out: 7.5 }]];
const P_F38 = [
  [PT0('2027-01-01'), { in: 0.75, cache: 0.075, out: 3.75 }],
  [Infinity, { in: 1.5, cache: 0.15, out: 7.5 }],
];
const P_OPUS = [[Infinity, { in: 4, cache: 0.2, out: 20 }]];
const P_SONNET = [[Infinity, { in: 2, cache: 0.1, out: 10 }]];

const PRICE_RULES = [
  { re: /orchestrator-neon/i, tiers: P_NE },
  { re: /orchestrator-argon/i, tiers: P_CA },
  { re: /orchestrator/i, tiers: P_CA },
  { re: /flash-worker/i, tiers: P_H },
  { re: /gemini-4-neon/i, tiers: P_NE },
  { re: /gemini-(4-)?helium/i, tiers: P_H },
  { re: /gemini-4-carbon/i, tiers: P_CA },
  { re: /gemini-4-argon/i, tiers: P_CA },
  { re: /gemini-4-hydrogen/i, tiers: P_H },
  { re: /gemini-3[.-]8-flash/i, tiers: P_F38 },
  { re: /claude-opus-5[.-]5/i, tiers: P_OPUS },
  { re: /claude-sonnet-5[.-]5/i, tiers: P_SONNET },
];

/** Model group a transcript row belongs to in Antigravity's quota summary. */
export function quotaGroupOfModel(model) {
  const name = String(model || '').toLowerCase();
  if (!name) return null;
  if (/claude|gpt|openai/.test(name)) return '3p';
  if (/gemini|orchestrator|flash-worker/.test(name)) return 'gemini';
  return null;
}

/** Price tier for a model at a given time (date-sensitive tiers included). */
export function priceForModel(model, at) {
  const name = String(model || '');
  if (!name) return null;
  const when = Number.isFinite(at) ? at : Date.now();
  for (const rule of PRICE_RULES) {
    if (!rule.re.test(name)) continue;
    const tier = rule.tiers.find(([until]) => when < until) || rule.tiers[rule.tiers.length - 1];
    return tier[1];
  }
  return null;
}

function tokenCount(value) {
  return Number.isFinite(value) && value > 0 ? value : 0;
}

/** Extract cost-relevant rows from one transcript.jsonl text. */
export function parseUsageTranscriptText(text) {
  const calls = [];
  let badLines = 0;
  for (const line of String(text || '').split('\n')) {
    if (!line.trim()) continue;
    let step;
    try {
      step = JSON.parse(line);
    } catch {
      badLines += 1;
      continue;
    }
    if (!step || step.source !== 'MODEL' || step.type !== 'PLANNER_RESPONSE') continue;

    const at = Date.parse(typeof step.created_at === 'string' ? step.created_at : '');
    if (!Number.isFinite(at)) {
      badLines += 1;
      continue;
    }
    const inputTokens = tokenCount(step.input_tokens);
    const cacheReadTokens = tokenCount(step.cache_read_tokens);
    const outputTokens = tokenCount(step.output_tokens);
    if (inputTokens + cacheReadTokens + outputTokens <= 0) continue;

    const model = typeof step.model === 'string' ? step.model : '';
    const price = priceForModel(model, at);
    const costUsd = price
      ? (inputTokens * price.in + cacheReadTokens * price.cache + outputTokens * price.out) / 1e6
      : null;

    calls.push({
      at,
      model,
      group: quotaGroupOfModel(model),
      inputTokens,
      cacheReadTokens,
      outputTokens,
      costUsd,
    });
  }
  return { calls, badLines };
}

function emptyBucket() {
  return {
    costUsd: 0,
    totalTokens: 0,
    inputTokens: 0,
    cacheReadTokens: 0,
    outputTokens: 0,
    calls: 0,
  };
}

function addCall(bucket, call) {
  bucket.costUsd += call.costUsd;
  bucket.inputTokens += call.inputTokens;
  bucket.cacheReadTokens += call.cacheReadTokens;
  bucket.outputTokens += call.outputTokens;
  bucket.totalTokens += call.inputTokens + call.cacheReadTokens + call.outputTokens;
  bucket.calls += 1;
}

/** Start of the local calendar day (machine timezone). */
export function startOfLocalDay(nowMs = Date.now()) {
  const date = new Date(nowMs);
  date.setHours(0, 0, 0, 0);
  return date.getTime();
}

/**
 * Sum priced and unpriced calls for one model group.
 * @param {Array<object>} calls parsed calls from all transcripts
 * @param {{ now: number, dayStart: number, cycleStart: number, group?: string }} options
 */
export function summarizeLocalUsage(calls, { now, dayStart, cycleStart, group = 'gemini' }) {
  const summary = {
    group,
    today: emptyBucket(),
    cycle: emptyBucket(),
    pricedCalls: 0,
    unpricedCalls: 0,
  };
  for (const call of Array.isArray(calls) ? calls : []) {
    if (!call || call.group !== group) continue;
    if (!Number.isFinite(call.at) || call.at > now) continue;
    if (!Number.isFinite(call.costUsd)) {
      summary.unpricedCalls += 1;
      continue;
    }
    summary.pricedCalls += 1;
    if (Number.isFinite(dayStart) && call.at >= dayStart) addCall(summary.today, call);
    if (Number.isFinite(cycleStart) && call.at >= cycleStart) addCall(summary.cycle, call);
  }
  return summary;
}

function iso(ms) {
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

function unavailable(base, reason) {
  return { ...base, ok: false, estimated: false, reason };
}

/**
 * Build the local-usage-vs-weekly-quota snapshot shown below the Gemini quota.
 *
 * @param {{ quota: object, calls: Array<object>, now?: number, dayStart?: number }} options
 */
export function buildLocalQuotaUsage({ quota, calls, now = Date.now(), dayStart = startOfLocalDay(now) }) {
  const base = {
    ok: false,
    estimated: false,
    group: 'gemini',
    bucketId: '',
    dayStart: iso(dayStart),
    cycleStart: null,
    resetAt: null,
    remainingFraction: null,
    usedFraction: null,
    today: emptyBucket(),
    cycle: emptyBucket(),
    pricedCalls: 0,
    unpricedCalls: 0,
    reason: 'no-quota',
  };

  if (!quota || quota.ok !== true) return unavailable(base, 'no-quota');
  const buckets = quota.gemini && Array.isArray(quota.gemini.buckets) ? quota.gemini.buckets : [];
  const weekly = buckets.find((bucket) => bucket && bucket.window === 'weekly');
  if (!weekly) return unavailable(base, 'no-weekly-bucket');

  const remainingFraction = Number.isFinite(weekly.remainingFraction)
    ? Math.min(1, Math.max(0, weekly.remainingFraction))
    : null;
  const usedFraction = remainingFraction === null ? null : 1 - remainingFraction;
  const resetMs = Date.parse(typeof weekly.resetTime === 'string' ? weekly.resetTime : '');
  if (!Number.isFinite(resetMs)) {
    return unavailable({ ...base, remainingFraction, usedFraction, bucketId: weekly.id || weekly.bucketId || '' }, 'no-reset-time');
  }

  const cycleStart = resetMs - WEEK_MS;
  const summary = summarizeLocalUsage(calls, { now, dayStart, cycleStart, group: 'gemini' });
  const withUsage = {
    ...base,
    ok: true,
    bucketId: weekly.id || weekly.bucketId || '',
    remainingFraction,
    usedFraction,
    resetAt: iso(resetMs),
    cycleStart: iso(cycleStart),
    today: summary.today,
    cycle: summary.cycle,
    pricedCalls: summary.pricedCalls,
    unpricedCalls: summary.unpricedCalls,
  };

  if (usedFraction === null) return unavailable(withUsage, 'no-fraction');
  if (resetMs <= now) return unavailable(withUsage, 'reset-pending');
  if (usedFraction < MIN_CAP_USED) return unavailable(withUsage, 'usage-too-low');
  if (!(summary.cycle.costUsd > 0)) return unavailable(withUsage, 'no-local-week-usage');

  const capUsd = summary.cycle.costUsd / usedFraction;
  return {
    ...withUsage,
    estimated: true,
    reason: null,
    capUsd,
    rough: usedFraction < ROUGH_CAP_USED,
    todayShare: summary.today.costUsd / capUsd,
    weekShare: summary.cycle.costUsd / capUsd,
  };
}

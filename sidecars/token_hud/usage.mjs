/**
 * Local usage accounting for the Token HUD.
 *
 * Antigravity's Gemini quota is consumed in proportion to the cost of the
 * tokens. This module turns local PLANNER_RESPONSE rows into API-price USD
 * estimates, then compares the device's own cost with the official weekly
 * quota reading. Everything here is pure: no file or network access.
 *
 * The weekly quota has no published dollar value. We derive it from the
 * current quota cycle's local cost and the official used fraction:
 *
 *   weeklyCapUsd ~= localCostSinceCycleStart / (1 - remainingFraction)
 *
 * The official quota cycle only calibrates that cap. The displayed "today"
 * and "this week" sums are calendar windows in the machine timezone (today
 * from local midnight; the week from Monday 00:00), so an Antigravity quota
 * reset does not clear them. When the current cycle has too little official
 * signal, the caller can pass the last saved cap.
 */

export const FIVE_HOUR_MS = 5 * 60 * 60 * 1000;
export const WEEK_MS = 7 * 24 * 60 * 60 * 1000;
export const MIN_CAP_USED = 0.01;
export const ROUGH_CAP_USED = 0.05;
export const MIN_DELTA_CAP_USED = 0.003;
export const ROUGH_DELTA_CAP_USED = 0.02;
export const SETTLE_MS = 6 * 60 * 1000;
export const PROVISIONAL_TICK_MIN_MS = 60 * 1000;
export const MIN_STEP_USED = 0.002;
const PRIOR_5H_GRACE_MS = 5 * 60 * 1000;
const INCOMPLETE_GAP_USED = 0.02;
const INCOMPLETE_PRIOR_RATIO_FACTOR = 0.75;
const DELTA_VS_CYCLE_MISMATCH = 1.25;
const MAX_TRACKER_SAMPLES = 60;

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
  { re: /gemini-(4-)?neon/i, tiers: P_NE },
  { re: /gemini-(4-)?helium/i, tiers: P_H },
  { re: /gemini-(4-)?carbon/i, tiers: P_CA },
  { re: /gemini-(4-)?argon/i, tiers: P_CA },
  { re: /gemini-(4-)?hydrogen/i, tiers: P_H },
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

/** Start of the local calendar week, Monday 00:00 (machine timezone). */
export function startOfLocalWeek(nowMs = Date.now()) {
  const date = new Date(nowMs);
  date.setHours(0, 0, 0, 0);
  const offset = (date.getDay() + 6) % 7; // Sunday = 6, Monday = 0
  date.setDate(date.getDate() - offset);
  return date.getTime();
}

/**
 * Sum priced and unpriced calls for one model group.
 * @param {Array<object>} calls parsed calls from all transcripts
 * @param {{ now: number, dayStart: number, weekStart: number, cycleStart: number, fiveHourStart?: number | null, group?: string }} options
 */
export function summarizeLocalUsage(calls, { now, dayStart, weekStart, cycleStart, fiveHourStart = null, group = 'gemini' }) {
  const summary = {
    group,
    today: emptyBucket(),
    week: emptyBucket(),
    cycle: emptyBucket(),
    cycleLastAt: null,
    priorTo5hCostUsd: 0,
    in5hSettledCostUsd: 0,
    pricedCalls: 0,
    unpricedCalls: 0,
  };
  const has5h = Number.isFinite(fiveHourStart) && Number.isFinite(cycleStart) && fiveHourStart > cycleStart;
  const priorBoundary = has5h ? fiveHourStart + PRIOR_5H_GRACE_MS : null;
  const settledCutoff = Number.isFinite(now) ? now - SETTLE_MS : NaN;

  for (const call of Array.isArray(calls) ? calls : []) {
    if (!call || call.group !== group) continue;
    if (!Number.isFinite(call.at) || call.at > now) continue;
    if (!Number.isFinite(call.costUsd)) {
      summary.unpricedCalls += 1;
      continue;
    }
    summary.pricedCalls += 1;
    if (Number.isFinite(dayStart) && call.at >= dayStart) addCall(summary.today, call);
    if (Number.isFinite(weekStart) && call.at >= weekStart) addCall(summary.week, call);
    if (Number.isFinite(cycleStart) && call.at >= cycleStart) {
      addCall(summary.cycle, call);
      if (summary.cycleLastAt === null || call.at > summary.cycleLastAt) summary.cycleLastAt = call.at;
      if (has5h) {
        if (call.at < priorBoundary) {
          summary.priorTo5hCostUsd += call.costUsd;
        } else if (Number.isFinite(settledCutoff) && call.at <= settledCutoff) {
          summary.in5hSettledCostUsd += call.costUsd;
        }
      }
    }
  }
  return summary;
}

function iso(ms) {
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

function unavailable(base, reason) {
  return { ...base, ok: false, estimated: false, capSource: null, reason };
}

/**
 * Detect when local transcripts cannot explain the official weekly usage
 * (for example on a second device joining mid-cycle, or after clearing
 * local conversations).
 *
 * Because the 5-hour cap never exceeds the 7-day weekly cap (C_5h <= C_weekly),
 * at least (usedWeekly - used5h) of the weekly quota MUST have been spent
 * before the current 5-hour window started. On a single device with complete
 * transcripts, local spend before fiveHourStart therefore must be at least
 * (usedWeekly - used5h) / usedWeekly of settled cycle spend.
 */
export function detectIncompleteCycle({
  usedWeekly,
  used5h,
  fiveHourStart,
  cycleStart,
  priorTo5hCostUsd,
  in5hSettledCostUsd,
}) {
  if (
    !Number.isFinite(usedWeekly) ||
    !Number.isFinite(used5h) ||
    !Number.isFinite(fiveHourStart) ||
    !Number.isFinite(cycleStart) ||
    fiveHourStart <= cycleStart ||
    usedWeekly <= 0
  ) {
    return false;
  }
  const minPriorWeekly = usedWeekly - used5h;
  if (minPriorWeekly < INCOMPLETE_GAP_USED) return false;
  const prior = Number.isFinite(priorTo5hCostUsd) && priorTo5hCostUsd > 0 ? priorTo5hCostUsd : 0;
  if (prior <= 0) return true;
  const in5hSettled = Number.isFinite(in5hSettledCostUsd) && in5hSettledCostUsd > 0 ? in5hSettledCostUsd : 0;
  const settledTotal = prior + in5hSettled;
  if (settledTotal <= 0) return true;
  const minPriorRatio = minPriorWeekly / usedWeekly;
  const localPriorRatio = prior / settledTotal;
  return localPriorRatio < minPriorRatio * INCOMPLETE_PRIOR_RATIO_FACTOR;
}

/**
 * Advance the per-cycle delta calibration tracker from a live quota reading.
 *
 * Each time the official weekly usedFraction ticks upward on a settled anchor,
 * we record (deltaUsed, deltaCostUsd). If usedFraction ticks upward while
 * local cost did not change, another device consumed quota: we skip that jump
 * and mark `otherDevice = true` so whole-cycle division is disabled.
 *
 * @param {object | null | undefined} prev
 * @param {{ resetAt: string | null, usedFraction: number, cycleCostUsd: number, lastCallAt?: number | null, fetchedAt?: number | null, now?: number }} obs
 */
export function updateCycleTracker(prev, obs) {
  const { resetAt, usedFraction, cycleCostUsd, lastCallAt = null, fetchedAt = null, now = Date.now() } = obs || {};
  if (!resetAt || !Number.isFinite(usedFraction) || usedFraction < 0 || !Number.isFinite(cycleCostUsd) || cycleCostUsd < 0) {
    return { tracker: prev || null, changed: false };
  }

  const quietEnough =
    cycleCostUsd === 0 ||
    (Number.isFinite(lastCallAt) && Number.isFinite(fetchedAt) && fetchedAt - lastCallAt >= SETTLE_MS);

  const sameCycle = Boolean(
    prev &&
    typeof prev === 'object' &&
    prev.resetAt === resetAt &&
    prev.last &&
    Number.isFinite(prev.last.used) &&
    Number.isFinite(prev.last.costUsd),
  );

  if (!sameCycle) {
    return {
      tracker: {
        resetAt,
        otherDevice: false,
        last: { used: usedFraction, costUsd: cycleCostUsd, settled: quietEnough, at: iso(now) },
        samples: [],
      },
      changed: true,
    };
  }

  const samples = Array.isArray(prev.samples) ? prev.samples.slice() : [];
  const last = prev.last;

  // Unexpected drop within the same resetAt: re-anchor cleanly.
  if (usedFraction < last.used - 1e-6) {
    return {
      tracker: {
        resetAt,
        otherDevice: Boolean(prev.otherDevice),
        last: { used: usedFraction, costUsd: cycleCostUsd, settled: quietEnough, at: iso(now) },
        samples: [],
      },
      changed: true,
    };
  }

  const deltaUsed = usedFraction - last.used;

  // Quota has not ticked upward enough yet: keep the anchor cost frozen,
  // unless an unsettled anchor has now been quiet long enough to settle.
  if (deltaUsed < MIN_STEP_USED) {
    if (!last.settled && quietEnough) {
      return {
        tracker: {
          resetAt,
          otherDevice: Boolean(prev.otherDevice),
          last: { used: usedFraction, costUsd: cycleCostUsd, settled: true, at: iso(now) },
          samples,
        },
        changed: true,
      };
    }
    return { tracker: prev, changed: false };
  }

  // Official quota ticked upward by >= MIN_STEP_USED.
  const deltaCostUsd = Math.max(0, cycleCostUsd - last.costUsd);
  let otherDevice = Boolean(prev.otherDevice);
  const lastAtMs = typeof last.at === 'string' ? Date.parse(last.at) : NaN;
  const elapsedMs = Number.isFinite(lastAtMs) ? now - lastAtMs : 0;
  if (deltaCostUsd <= 0) {
    otherDevice = true;
  } else if (last.settled) {
    samples.push({ deltaUsed, deltaCostUsd, at: iso(now) });
    if (samples.length > MAX_TRACKER_SAMPLES) samples.splice(0, samples.length - MAX_TRACKER_SAMPLES);
  } else if (elapsedMs >= PROVISIONAL_TICK_MIN_MS) {
    // Allow a meaningful first tick (>= 1 min after boot) to provide an immediate
    // provisional rough estimate; it is automatically replaced once settled samples arrive.
    samples.push({ deltaUsed, deltaCostUsd, provisional: true, at: iso(now) });
    if (samples.length > MAX_TRACKER_SAMPLES) samples.splice(0, samples.length - MAX_TRACKER_SAMPLES);
  }

  return {
    tracker: {
      resetAt,
      otherDevice,
      last: { used: usedFraction, costUsd: cycleCostUsd, settled: true, at: iso(now) },
      samples,
    },
    changed: true,
  };
}

/**
 * Estimate weekly cap USD from recorded (deltaUsed, deltaCostUsd) steps.
 *
 * Simultaneous activity on another device always inflates deltaUsed without
 * adding local deltaCostUsd, pulling deltaCostUsd / deltaUsed *downward*.
 * Filtering out steps far below the weighted 75th-percentile rate rejects
 * mixed-device intervals while summing the kept steps cancels server-side
 * billing-boundary lag.
 */
function aggregateDeltaSamples(valid, forceRough = false) {
  if (valid.length === 0) return null;
  const sorted = valid.slice().sort((a, b) => a.rate - b.rate);
  const totalWeight = sorted.reduce((sum, s) => sum + s.deltaUsed, 0);
  const targetWeight = totalWeight * 0.75;
  let cum = 0;
  let p75 = sorted[sorted.length - 1].rate;
  for (const s of sorted) {
    cum += s.deltaUsed;
    if (cum >= targetWeight) {
      p75 = s.rate;
      break;
    }
  }

  const floorRate = p75 * 0.5;
  const kept = sorted.filter((s) => s.rate >= floorRate);
  const totalDeltaUsed = kept.reduce((sum, s) => sum + s.deltaUsed, 0);
  const totalDeltaCostUsd = kept.reduce((sum, s) => sum + s.deltaCostUsd, 0);
  if (totalDeltaUsed < MIN_DELTA_CAP_USED || !(totalDeltaCostUsd > 0)) {
    return {
      ready: false,
      capUsd: null,
      rough: true,
      totalDeltaUsed,
      totalDeltaCostUsd,
      sampleCount: kept.length,
    };
  }
  return {
    ready: true,
    capUsd: totalDeltaCostUsd / totalDeltaUsed,
    rough: forceRough || totalDeltaUsed < ROUGH_DELTA_CAP_USED,
    totalDeltaUsed,
    totalDeltaCostUsd,
    sampleCount: kept.length,
  };
}

export function estimateDeltaCap(tracker) {
  const raw = tracker && Array.isArray(tracker.samples) ? tracker.samples : [];
  const settled = [];
  const all = [];
  for (const s of raw) {
    if (!s || !Number.isFinite(s.deltaUsed) || s.deltaUsed <= 0 || !Number.isFinite(s.deltaCostUsd) || s.deltaCostUsd <= 0) {
      continue;
    }
    const item = { deltaUsed: s.deltaUsed, deltaCostUsd: s.deltaCostUsd, rate: s.deltaCostUsd / s.deltaUsed };
    all.push(item);
    if (!s.provisional) settled.push(item);
  }
  if (all.length === 0) return null;

  const settledEst = aggregateDeltaSamples(settled, false);
  if (settledEst && settledEst.ready) return settledEst;
  return aggregateDeltaSamples(all, true);
}

/**
 * Build the local-usage-vs-weekly-quota snapshot shown below the Gemini quota.
 *
 * `today` is the local calendar day and `week` is the local calendar week
 * (Monday 00:00 -> now). Neither is tied to Antigravity's quota resets. The
 * weekly cap is normally calibrated from the current cycle's local spend, but
 * when another device or cleared local history makes the local cycle
 * incomplete, whole-cycle division is disabled and the sidecar falls back to
 * delta calibration (dCost / dUsed) or a previously valid saved cap.
 *
 * @param {{ quota: object, calls: Array<object>, now?: number, dayStart?: number, weekStart?: number, knownCap?: { usd: number, rough?: boolean, source?: string, resetAt?: string | null } | null, tracker?: object | null }} options
 */
export function buildLocalQuotaUsage({
  quota,
  calls,
  now = Date.now(),
  dayStart = startOfLocalDay(now),
  weekStart = startOfLocalWeek(now),
  knownCap = null,
  tracker = null,
}) {
  const base = {
    ok: false,
    estimated: false,
    group: 'gemini',
    bucketId: '',
    dayStart: iso(dayStart),
    weekStart: iso(weekStart),
    cycleStart: null,
    resetAt: null,
    remainingFraction: null,
    usedFraction: null,
    today: emptyBucket(),
    week: emptyBucket(),
    cycle: emptyBucket(),
    pricedCalls: 0,
    unpricedCalls: 0,
    incompleteCycle: false,
    capSource: null,
    reason: 'no-quota',
  };

  const quotaOk = Boolean(quota && quota.ok === true);
  const buckets = quotaOk && quota.gemini && Array.isArray(quota.gemini.buckets) ? quota.gemini.buckets : [];
  const weekly = buckets.find((bucket) => bucket && bucket.window === 'weekly') || null;
  const fiveHour = buckets.find((bucket) => bucket && bucket.window === '5h') || null;
  const bucketId = weekly ? (weekly.id || weekly.bucketId || '') : '';
  const remainingFraction = weekly && Number.isFinite(weekly.remainingFraction)
    ? Math.min(1, Math.max(0, weekly.remainingFraction))
    : null;
  const usedFraction = remainingFraction === null ? null : 1 - remainingFraction;
  const parsedReset = weekly ? Date.parse(typeof weekly.resetTime === 'string' ? weekly.resetTime : '') : NaN;
  const resetMs = Number.isFinite(parsedReset) ? parsedReset : null;
  const resetIso = iso(resetMs);
  const cycleStart = resetMs === null ? null : resetMs - WEEK_MS;

  const remaining5h = fiveHour && Number.isFinite(fiveHour.remainingFraction)
    ? Math.min(1, Math.max(0, fiveHour.remainingFraction))
    : null;
  const used5h = remaining5h === null ? null : 1 - remaining5h;
  const parsed5hReset = fiveHour ? Date.parse(typeof fiveHour.resetTime === 'string' ? fiveHour.resetTime : '') : NaN;
  const fiveHourStart = Number.isFinite(parsed5hReset) && parsed5hReset > now ? parsed5hReset - FIVE_HOUR_MS : null;

  const summary = summarizeLocalUsage(calls, { now, dayStart, weekStart, cycleStart, fiveHourStart, group: 'gemini' });

  const incompleteBy5h = detectIncompleteCycle({
    usedWeekly: usedFraction,
    used5h,
    fiveHourStart,
    cycleStart,
    priorTo5hCostUsd: summary.priorTo5hCostUsd,
    in5hSettledCostUsd: summary.in5hSettledCostUsd,
  });

  const activeTracker = tracker && resetIso && tracker.resetAt === resetIso ? tracker : null;
  const deltaEstimate = estimateDeltaCap(activeTracker);

  const cycleCapOk =
    quotaOk &&
    Boolean(weekly) &&
    usedFraction !== null &&
    usedFraction >= MIN_CAP_USED &&
    resetMs !== null &&
    resetMs > now &&
    summary.cycle.costUsd > 0;
  const cycleCapUsd = cycleCapOk ? summary.cycle.costUsd / usedFraction : null;

  const incompleteByDelta = Boolean(
    deltaEstimate &&
    deltaEstimate.ready &&
    cycleCapUsd !== null &&
    deltaEstimate.capUsd > cycleCapUsd * DELTA_VS_CYCLE_MISMATCH,
  );
  const incompleteCycle = Boolean(incompleteBy5h || (activeTracker && activeTracker.otherDevice) || incompleteByDelta);

  const withUsage = {
    ...base,
    ok: true,
    bucketId,
    remainingFraction,
    usedFraction,
    resetAt: resetIso,
    cycleStart: iso(cycleStart),
    today: summary.today,
    week: summary.week,
    cycle: summary.cycle,
    pricedCalls: summary.pricedCalls,
    unpricedCalls: summary.unpricedCalls,
    incompleteCycle,
  };

  // A previously saved cap computed by whole-cycle division during this exact
  // incomplete cycle is poisoned; discard it instead of reusing it.
  const savedPoisoned = Boolean(
    knownCap &&
    incompleteCycle &&
    knownCap.source !== 'delta' &&
    resetIso &&
    knownCap.resetAt === resetIso,
  );
  const hasKnownCap = Boolean(!savedPoisoned && knownCap && Number.isFinite(knownCap.usd) && knownCap.usd > 0);
  const cycleRough = usedFraction !== null && usedFraction < ROUGH_CAP_USED;

  let capUsd = null;
  let capSource = null;
  let rough = false;

  if (!incompleteCycle && cycleCapOk) {
    if (!(cycleRough && hasKnownCap && !knownCap.rough)) {
      capUsd = cycleCapUsd;
      capSource = 'cycle';
      rough = cycleRough;
    } else {
      capUsd = knownCap.usd;
      capSource = 'saved';
      rough = Boolean(knownCap.rough);
    }
  } else if (deltaEstimate && deltaEstimate.ready) {
    if (!(deltaEstimate.rough && hasKnownCap && !knownCap.rough)) {
      capUsd = deltaEstimate.capUsd;
      capSource = 'delta';
      rough = deltaEstimate.rough;
    } else {
      capUsd = knownCap.usd;
      capSource = 'saved';
      rough = Boolean(knownCap.rough);
    }
  } else if (hasKnownCap) {
    capUsd = knownCap.usd;
    capSource = 'saved';
    rough = Boolean(knownCap.rough);
  }

  if (capUsd !== null) {
    return {
      ...withUsage,
      ok: true,
      estimated: true,
      reason: null,
      capUsd,
      capSource,
      rough,
      todayShare: summary.today.costUsd / capUsd,
      weekShare: summary.week.costUsd / capUsd,
    };
  }

  let reason = 'no-cap-yet';
  if (!quotaOk) reason = 'no-quota';
  else if (!weekly) reason = 'no-weekly-bucket';
  else if (resetMs === null) reason = 'no-reset-time';
  else if (usedFraction === null) reason = 'no-fraction';
  else if (resetMs <= now) reason = 'reset-pending';
  else if (incompleteCycle) reason = 'incomplete-local-history';
  else if (usedFraction < MIN_CAP_USED) reason = 'usage-too-low';
  else if (!(summary.cycle.costUsd > 0)) reason = 'no-local-week-usage';
  return unavailable(withUsage, reason);
}

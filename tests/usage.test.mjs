import test from 'node:test';
import assert from 'node:assert/strict';
import {
  FIVE_HOUR_MS,
  SETTLE_MS,
  WEEK_MS,
  buildLocalQuotaUsage,
  detectIncompleteCycle,
  estimateDeltaCap,
  parseUsageTranscriptText,
  priceForModel,
  quotaGroupOfModel,
  startOfLocalDay,
  startOfLocalWeek,
  summarizeLocalUsage,
  updateCycleTracker,
} from '../sidecars/token_hud/usage.mjs';

const step = (overrides = {}) => ({
  source: 'MODEL',
  type: 'PLANNER_RESPONSE',
  status: 'DONE',
  model: 'gemini-4-neon-medium',
  input_tokens: 1_000_000,
  cache_read_tokens: 0,
  output_tokens: 0,
  created_at: '2026-12-28T04:00:00Z',
  ...overrides,
});

test('prices match Gemini, Claude and internal Orchestrator model names', () => {
  const at = Date.parse('2026-12-28T04:00:00Z');
  assert.equal(priceForModel('gemini-4-neon-medium', at).in, 3);
  assert.equal(priceForModel('gemini-4-neon-high', at).cache, 0.15);
  assert.equal(priceForModel('gemini-4-neon-medium', at).out, 15);
  assert.equal(priceForModel('gemini-4-hydrogen-tiered-high', at).in, 1.5);
  assert.equal(priceForModel('gemini-helium-tiered-xhigh', at).in, 1.5);
  assert.equal(priceForModel('gemini-pro-orchestrator-neon', at).in, 3);
  assert.equal(priceForModel('gemini-flash-worker-agy', at).in, 1.5);
  assert.equal(priceForModel('claude-opus-5-5-medium', at).out, 20);
  assert.equal(priceForModel('claude-sonnet-5-5-medium', at).out, 10);
  assert.equal(priceForModel('some-future-model', at), null);
});

test('date-sensitive Carbon/Argon and 3.8 Flash prices switch at the right time', () => {
  assert.equal(priceForModel('gemini-4-carbon-medium', Date.parse('2026-11-30T12:00:00Z')).in, 2);
  assert.equal(priceForModel('gemini-4-carbon-medium', Date.parse('2026-12-02T12:00:00Z')).in, 4);
  assert.equal(priceForModel('gemini-4-argon-medium', Date.parse('2026-12-02T12:00:00Z')).out, 20);
  assert.equal(priceForModel('gemini-3.8-flash', Date.parse('2026-12-31T12:00:00Z')).in, 0.75);
  assert.equal(priceForModel('gemini-3.8-flash', Date.parse('2027-01-02T12:00:00Z')).in, 1.5);
});

test('model groups separate Gemini quota from Claude/GPT quota', () => {
  assert.equal(quotaGroupOfModel('gemini-4-neon-medium'), 'gemini');
  assert.equal(quotaGroupOfModel('gemini-pro-orchestrator-neon'), 'gemini');
  assert.equal(quotaGroupOfModel('gemini-flash-worker-agy'), 'gemini');
  assert.equal(quotaGroupOfModel('claude-sonnet-5-5-medium'), '3p');
  assert.equal(quotaGroupOfModel('gpt-oss-120b'), '3p');
  assert.equal(quotaGroupOfModel(''), null);
});

test('parses only PLANNER_RESPONSE rows and converts tokens to API-equivalent cost', () => {
  const text = [
    JSON.stringify(step()),
    JSON.stringify(step({ created_at: '2026-12-28T05:00:00Z', input_tokens: 0, cache_read_tokens: 1_000_000 })),
    JSON.stringify({ source: 'USER_EXPLICIT', type: 'USER_INPUT', created_at: '2026-12-28T04:00:00Z', content: 'hi' }),
    JSON.stringify(step({ model: 'claude-opus-5-5-medium' })),
    JSON.stringify(step({ model: 'gemini-future-model' })),
    'not json',
  ].join('\n');
  const parsed = parseUsageTranscriptText(text);
  assert.equal(parsed.calls.length, 4);
  assert.equal(parsed.badLines, 1);
  assert.equal(parsed.calls[0].group, 'gemini');
  assert.ok(Math.abs(parsed.calls[0].costUsd - 3) < 1e-9);
  assert.ok(Math.abs(parsed.calls[1].costUsd - 0.15) < 1e-9);
  assert.equal(parsed.calls[2].group, '3p');
  assert.ok(Math.abs(parsed.calls[2].costUsd - 4) < 1e-9);
  assert.equal(parsed.calls[3].costUsd, null);
});

test('sums today, the calendar week and the quota cycle for the Gemini group only', () => {
  const now = Date.parse('2026-12-28T12:00:00Z');
  const dayStart = Date.parse('2026-12-27T16:00:00Z');
  const weekStart = Date.parse('2026-12-27T16:00:00Z');
  const cycleStart = Date.parse('2026-12-28T01:22:51Z');
  const call = (at, costUsd, extra = {}) => ({
    at: Date.parse(at),
    group: 'gemini',
    inputTokens: 100,
    cacheReadTokens: 200,
    outputTokens: 50,
    costUsd,
    ...extra,
  });
  const calls = [
    call('2026-12-28T01:13:06Z', 3), // today, before this weekly cycle
    call('2026-12-28T02:00:00Z', 1.5), // today and this cycle
    call('2026-12-27T20:00:00Z', 0.3), // today, before the cycle
    call('2026-12-28T03:00:00Z', 4, { group: '3p' }), // other quota pool
    call('2026-12-29T00:00:00Z', 9), // future row, ignored
    call('2026-12-28T04:00:00Z', null), // unpriced Gemini model
  ];
  const s = summarizeLocalUsage(calls, { now, dayStart, weekStart, cycleStart });
  assert.ok(Math.abs(s.today.costUsd - 4.8) < 1e-9);
  assert.equal(s.today.calls, 3);
  assert.equal(s.today.totalTokens, 1050);
  assert.ok(Math.abs(s.week.costUsd - 4.8) < 1e-9);
  assert.equal(s.week.calls, 3);
  assert.ok(Math.abs(s.cycle.costUsd - 1.5) < 1e-9);
  assert.equal(s.cycle.calls, 1);
  assert.equal(s.pricedCalls, 3);
  assert.equal(s.unpricedCalls, 1);
});

test('derives the weekly cap and both local shares from live quota shape', () => {
  const now = Date.parse('2026-12-28T12:00:00Z');
  const quota = {
    ok: true,
    gemini: {
      displayName: 'Gemini Models',
      buckets: [
        { window: 'weekly', id: 'gemini-weekly', remainingFraction: 0.75, resetTime: '2027-01-04T01:22:51Z' },
        { window: '5h', id: 'gemini-5h', remainingFraction: 0.5, resetTime: '2026-12-28T13:00:00Z' },
      ],
    },
  };
  const calls = [
    { at: Date.parse('2026-12-28T02:00:00Z'), group: 'gemini', inputTokens: 1, cacheReadTokens: 0, outputTokens: 0, costUsd: 2 },
    { at: Date.parse('2026-12-27T20:00:00Z'), group: 'gemini', inputTokens: 1, cacheReadTokens: 0, outputTokens: 0, costUsd: 0.3 },
    { at: Date.parse('2026-12-28T03:00:00Z'), group: '3p', inputTokens: 1, cacheReadTokens: 0, outputTokens: 0, costUsd: 4 },
  ];
  const weekStart = Date.parse('2026-12-27T16:00:00Z');
  const out = buildLocalQuotaUsage({ quota, calls, now, dayStart: weekStart, weekStart });
  assert.equal(out.ok, true);
  assert.equal(out.estimated, true);
  assert.equal(out.reason, null);
  assert.equal(out.capSource, 'cycle');
  assert.equal(out.bucketId, 'gemini-weekly');
  assert.equal(out.weekStart, '2026-12-27T16:00:00.000Z');
  assert.equal(out.resetAt, '2027-01-04T01:22:51.000Z');
  assert.equal(out.cycleStart, new Date(Date.parse('2027-01-04T01:22:51Z') - WEEK_MS).toISOString());
  assert.ok(Math.abs(out.usedFraction - 0.25) < 1e-12);
  assert.ok(Math.abs(out.capUsd - 8) < 1e-9);
  assert.ok(Math.abs(out.todayShare - 2.3 / 8) < 1e-9);
  assert.ok(Math.abs(out.weekShare - 2.3 / 8) < 1e-9);
  assert.equal(out.rough, false);
});

test('calendar week and today survive a quota reset and can exceed 100%', () => {
  const now = Date.parse('2026-12-30T12:00:00Z');
  const dayStart = Date.parse('2026-12-30T00:00:00Z');
  const weekStart = Date.parse('2026-12-28T00:00:00Z');
  const call = (at, costUsd) => ({
    at: Date.parse(at),
    group: 'gemini',
    inputTokens: 1,
    cacheReadTokens: 0,
    outputTokens: 0,
    costUsd,
  });
  const calls = [
    call('2026-12-28T10:00:00Z', 80), // earlier quota cycle, same calendar week
    call('2026-12-29T10:00:00Z', 20), // earlier quota cycle
    call('2026-12-29T14:00:00Z', 40), // current quota cycle
    call('2026-12-30T10:00:00Z', 20), // today, current quota cycle
  ];
  // Current quota cycle started 12-29 12:00Z; it used 60 of an estimated 100 cap.
  const quota = {
    ok: true,
    gemini: {
      buckets: [
        { window: 'weekly', id: 'gemini-weekly', remainingFraction: 0.4, resetTime: '2027-01-05T12:00:00Z' },
      ],
    },
  };
  let out = buildLocalQuotaUsage({ quota, calls, now, dayStart, weekStart });
  assert.equal(out.estimated, true);
  assert.equal(out.capSource, 'cycle');
  assert.ok(Math.abs(out.capUsd - 100) < 1e-9);
  assert.ok(Math.abs(out.usedFraction - 0.6) < 1e-12);
  assert.ok(Math.abs(out.cycle.costUsd - 60) < 1e-9);
  assert.ok(Math.abs(out.today.costUsd - 20) < 1e-9);
  assert.ok(Math.abs(out.week.costUsd - 160) < 1e-9);
  assert.ok(Math.abs(out.todayShare - 0.2) < 1e-9);
  assert.ok(Math.abs(out.weekShare - 1.6) < 1e-9);

  // Right after another reset the fresh official share is too small to calibrate:
  // keep the last cap instead of showing "—" or resetting the counters.
  const afterReset = {
    ok: true,
    gemini: {
      buckets: [
        { window: 'weekly', id: 'gemini-weekly', remainingFraction: 0.999, resetTime: '2027-01-05T12:00:00Z' },
      ],
    },
  };
  const moreCalls = calls.concat([call('2026-12-30T11:00:00Z', 5)]);
  out = buildLocalQuotaUsage({
    quota: afterReset,
    calls: moreCalls,
    now,
    dayStart,
    weekStart,
    knownCap: { usd: 100, rough: false },
  });
  assert.equal(out.estimated, true);
  assert.equal(out.capSource, 'saved');
  assert.ok(Math.abs(out.capUsd - 100) < 1e-9);
  assert.ok(Math.abs(out.today.costUsd - 25) < 1e-9);
  assert.ok(Math.abs(out.week.costUsd - 165) < 1e-9);
  assert.ok(Math.abs(out.todayShare - 0.25) < 1e-9);
  assert.ok(Math.abs(out.weekShare - 1.65) < 1e-9);
});

test('uses the saved cap when the quota endpoint is temporarily unavailable', () => {
  const now = Date.parse('2026-12-30T12:00:00Z');
  const dayStart = Date.parse('2026-12-30T00:00:00Z');
  const weekStart = Date.parse('2026-12-28T00:00:00Z');
  const calls = [
    { at: Date.parse('2026-12-29T10:00:00Z'), group: 'gemini', inputTokens: 1, cacheReadTokens: 0, outputTokens: 0, costUsd: 30 },
    { at: Date.parse('2026-12-30T10:00:00Z'), group: 'gemini', inputTokens: 1, cacheReadTokens: 0, outputTokens: 0, costUsd: 10 },
  ];
  const out = buildLocalQuotaUsage({
    quota: { ok: false },
    calls,
    now,
    dayStart,
    weekStart,
    knownCap: { usd: 100, rough: true },
  });
  assert.equal(out.estimated, true);
  assert.equal(out.capSource, 'saved');
  assert.equal(out.rough, true);
  assert.ok(Math.abs(out.todayShare - 0.1) < 1e-9);
  assert.ok(Math.abs(out.weekShare - 0.4) < 1e-9);
});

test('keeps a calibrated saved cap while the fresh cycle is still rough (<5%)', () => {
  const now = Date.parse('2026-12-30T12:00:00Z');
  const dayStart = Date.parse('2026-12-30T00:00:00Z');
  const weekStart = Date.parse('2026-12-28T00:00:00Z');
  const calls = [
    { at: Date.parse('2026-12-30T10:00:00Z'), group: 'gemini', inputTokens: 1, cacheReadTokens: 0, outputTokens: 0, costUsd: 3 },
  ];
  const roughQuota = {
    ok: true,
    gemini: {
      buckets: [{ window: 'weekly', id: 'gemini-weekly', remainingFraction: 0.98, resetTime: '2027-01-06T00:00:00Z' }],
    },
  };

  // With a non-rough saved cap, do not replace it with the noisy 2% rough cycle estimate.
  let out = buildLocalQuotaUsage({
    quota: roughQuota,
    calls,
    now,
    dayStart,
    weekStart,
    knownCap: { usd: 100, rough: false },
  });
  assert.equal(out.capSource, 'saved');
  assert.equal(out.rough, false);
  assert.ok(Math.abs(out.capUsd - 100) < 1e-9);

  // If the saved cap itself was rough, allow the new cycle to update it.
  out = buildLocalQuotaUsage({
    quota: roughQuota,
    calls,
    now,
    dayStart,
    weekStart,
    knownCap: { usd: 100, rough: true },
  });
  assert.equal(out.capSource, 'cycle');
  assert.equal(out.rough, true);
  assert.ok(Math.abs(out.capUsd - 150) < 1e-9);

  // Once official usage reaches >= 5%, recalibrate from the live cycle.
  const solidQuota = {
    ok: true,
    gemini: {
      buckets: [{ window: 'weekly', id: 'gemini-weekly', remainingFraction: 0.94, resetTime: '2027-01-06T00:00:00Z' }],
    },
  };
  out = buildLocalQuotaUsage({
    quota: solidQuota,
    calls,
    now,
    dayStart,
    weekStart,
    knownCap: { usd: 100, rough: false },
  });
  assert.equal(out.capSource, 'cycle');
  assert.equal(out.rough, false);
  assert.ok(Math.abs(out.capUsd - 50) < 1e-9);
});

test('reports unavailable reasons instead of guessing', () => {
  const now = Date.parse('2026-12-28T12:00:00Z');
  const dayStart = Date.parse('2026-12-27T16:00:00Z');
  const weekStart = Date.parse('2026-12-27T16:00:00Z');
  const call = { at: Date.parse('2026-12-28T02:00:00Z'), group: 'gemini', inputTokens: 1, cacheReadTokens: 0, outputTokens: 0, costUsd: 2 };
  const quotaWith = (remainingFraction, resetTime = '2027-01-04T01:22:51Z') => ({
    ok: true,
    gemini: { buckets: [{ window: 'weekly', remainingFraction, resetTime }] },
  });

  let out = buildLocalQuotaUsage({ quota: quotaWith(0.995), calls: [call], now, dayStart, weekStart });
  assert.equal(out.estimated, false);
  assert.equal(out.reason, 'usage-too-low');

  out = buildLocalQuotaUsage({ quota: quotaWith(0.75), calls: [], now, dayStart, weekStart });
  assert.equal(out.estimated, false);
  assert.equal(out.reason, 'no-local-week-usage');

  out = buildLocalQuotaUsage({ quota: quotaWith(0.75, '2026-12-28T00:00:00Z'), calls: [call], now, dayStart, weekStart });
  assert.equal(out.estimated, false);
  assert.equal(out.reason, 'reset-pending');

  out = buildLocalQuotaUsage({
    quota: { ok: true, gemini: { buckets: [{ window: '5h', remainingFraction: 0.5, resetTime: '2026-12-28T13:00:00Z' }] } },
    calls: [call],
    now,
    dayStart,
    weekStart,
  });
  assert.equal(out.estimated, false);
  assert.equal(out.reason, 'no-weekly-bucket');
});

test('startOfLocalDay returns local midnight', () => {
  const now = Date.parse('2026-12-28T12:34:56Z');
  const start = startOfLocalDay(now);
  const date = new Date(start);
  assert.equal(date.getHours(), 0);
  assert.equal(date.getMinutes(), 0);
  assert.equal(date.getSeconds(), 0);
  assert.equal(date.getMilliseconds(), 0);
  assert.ok(start <= now && now - start < 24 * 60 * 60 * 1000);
});

test('startOfLocalWeek returns Monday midnight', () => {
  const now = Date.parse('2026-12-30T12:34:56Z'); // Wednesday
  const start = startOfLocalWeek(now);
  const date = new Date(start);
  assert.equal(date.getDay(), 1);
  assert.equal(date.getHours(), 0);
  assert.equal(date.getMinutes(), 0);
  assert.equal(date.getSeconds(), 0);
  assert.equal(date.getMilliseconds(), 0);
  assert.ok(start <= now && now - start < 7 * 24 * 60 * 60 * 1000);
});

test('detectIncompleteCycle flags a second device joining mid-cycle and spares complete single-device history', () => {
  const cycleStart = Date.parse('2026-12-28T01:22:51Z');
  const fiveHourStart = Date.parse('2026-12-29T12:33:15Z');

  // Second device (Win11): 23.55% weekly used, only 3.2% 5h used, zero prior local spend.
  assert.equal(
    detectIncompleteCycle({
      usedWeekly: 0.2355,
      used5h: 0.032,
      fiveHourStart,
      cycleStart,
      priorTo5hCostUsd: 0,
      in5hSettledCostUsd: 0.38,
    }),
    true,
  );

  // Partial second device: $0.50 prior on Win11 + $0.50 settled in 5h (50% prior),
  // whereas at least (23.55 - 3.2) / 23.55 = 86.4% had to come before the 5h window.
  assert.equal(
    detectIncompleteCycle({
      usedWeekly: 0.2355,
      used5h: 0.032,
      fiveHourStart,
      cycleStart,
      priorTo5hCostUsd: 0.5,
      in5hSettledCostUsd: 0.5,
    }),
    true,
  );

  // Single device (Mac): $8.73 prior + $0.38 in 5h (95.8% prior) -> complete.
  assert.equal(
    detectIncompleteCycle({
      usedWeekly: 0.2355,
      used5h: 0.032,
      fiveHourStart,
      cycleStart,
      priorTo5hCostUsd: 8.73,
      in5hSettledCostUsd: 0.38,
    }),
    false,
  );

  // Single device bursting in the last 5h (used5h >= usedWeekly) -> complete.
  assert.equal(
    detectIncompleteCycle({
      usedWeekly: 0.1,
      used5h: 0.25,
      fiveHourStart,
      cycleStart,
      priorTo5hCostUsd: 1,
      in5hSettledCostUsd: 3,
    }),
    false,
  );
});

test('updateCycleTracker and estimateDeltaCap calibrate the true weekly cap across multi-device jumps', () => {
  const resetAt = '2027-01-04T01:22:51.000Z';
  const t0 = Date.parse('2026-12-29T13:00:00Z');

  // Boot mid-conversation (recent local call within SETTLE_MS): anchor starts unsettled.
  let res = updateCycleTracker(null, {
    resetAt,
    usedFraction: 0.2255,
    cycleCostUsd: 0.38,
    lastCallAt: t0 - 30_000,
    fetchedAt: t0,
    now: t0,
  });
  assert.equal(res.changed, true);
  assert.equal(res.tracker.last.settled, false);

  // First quota jump establishes a clean synchronized anchor without recording a biased sample.
  res = updateCycleTracker(res.tracker, {
    resetAt,
    usedFraction: 0.2355,
    cycleCostUsd: 0.43,
    lastCallAt: t0 + 10_000,
    fetchedAt: t0 + 15_000,
    now: t0 + 15_000,
  });
  assert.equal(res.tracker.last.settled, true);
  assert.equal(res.tracker.samples.length, 0);

  // Another device uses 5% while this machine sits idle (cost stays 0.43): skipped & flagged.
  res = updateCycleTracker(res.tracker, {
    resetAt,
    usedFraction: 0.2855,
    cycleCostUsd: 0.43,
    lastCallAt: t0 + 10_000,
    fetchedAt: t0 + 600_000,
    now: t0 + 600_000,
  });
  assert.equal(res.tracker.otherDevice, true);
  assert.equal(res.tracker.samples.length, 0);

  // Local-only intervals on this machine (true weekly cap = $40), plus one mixed-device interval.
  // Step 1: +0.01 used, +$0.50 local (lag +$0.10)
  res = updateCycleTracker(res.tracker, {
    resetAt,
    usedFraction: 0.2955,
    cycleCostUsd: 0.93,
    lastCallAt: t0 + 900_000,
    fetchedAt: t0 + 900_000,
    now: t0 + 900_000,
  });
  // Step 2: +0.01 used, +$0.30 local (lag catches up -> sum of step 1+2 = $0.80 / 0.02 = $40)
  res = updateCycleTracker(res.tracker, {
    resetAt,
    usedFraction: 0.3055,
    cycleCostUsd: 1.23,
    lastCallAt: t0 + 1_200_000,
    fetchedAt: t0 + 1_200_000,
    now: t0 + 1_200_000,
  });
  // Step 3: mixed-device interval (+0.05 used, only +$0.40 local -> $8/cap outlier)
  res = updateCycleTracker(res.tracker, {
    resetAt,
    usedFraction: 0.3555,
    cycleCostUsd: 1.63,
    lastCallAt: t0 + 1_500_000,
    fetchedAt: t0 + 1_500_000,
    now: t0 + 1_500_000,
  });
  // Step 4: local-only (+0.02 used, +$0.80 local)
  res = updateCycleTracker(res.tracker, {
    resetAt,
    usedFraction: 0.3755,
    cycleCostUsd: 2.43,
    lastCallAt: t0 + 1_800_000,
    fetchedAt: t0 + 1_800_000,
    now: t0 + 1_800_000,
  });

  const est = estimateDeltaCap(res.tracker);
  assert.equal(est.ready, true);
  assert.equal(est.sampleCount, 3);
  assert.ok(Math.abs(est.capUsd - 40) < 1e-9);
  assert.equal(est.rough, false); // 0.04 >= ROUGH_DELTA_CAP_USED (0.02)
});

test('buildLocalQuotaUsage rejects bogus whole-cycle cap on second device and switches to delta cap once ready', () => {
  const now = Date.parse('2026-12-29T13:05:00Z');
  const dayStart = Date.parse('2026-12-28T16:00:00Z');
  const weekStart = Date.parse('2026-12-27T16:00:00Z');
  const resetAt = '2027-01-04T01:22:51.000Z';
  const quota = {
    ok: true,
    gemini: {
      buckets: [
        { window: 'weekly', id: 'gemini-weekly', remainingFraction: 0.7645, resetTime: resetAt },
        { window: '5h', id: 'gemini-5h', remainingFraction: 0.968, resetTime: new Date(now + FIVE_HOUR_MS - 30 * 60_000).toISOString() },
      ],
    },
  };
  const calls = [
    { at: now - 5 * 60_000, group: 'gemini', inputTokens: 1, cacheReadTokens: 0, outputTokens: 0, costUsd: 0.4 },
  ];

  // Even if an old v0.2.1 run saved a poisoned $1.70 cap for this exact cycle, discard it.
  const waiting = buildLocalQuotaUsage({
    quota,
    calls,
    now,
    dayStart,
    weekStart,
    knownCap: { usd: 1.7, rough: false, source: 'cycle', resetAt },
  });
  assert.equal(waiting.incompleteCycle, true);
  assert.equal(waiting.estimated, false);
  assert.equal(waiting.reason, 'incomplete-local-history');
  assert.ok(Math.abs(waiting.today.costUsd - 0.4) < 1e-9);

  // Once a settled delta sample arrives ($0.40 / 0.01 = $40), report 1.0% instead of 23.6%.
  const tracker = {
    resetAt,
    otherDevice: false,
    last: { used: 0.2455, costUsd: 0.8, settled: true, at: new Date(now).toISOString() },
    samples: [{ deltaUsed: 0.01, deltaCostUsd: 0.4, at: new Date(now).toISOString() }],
  };
  const calibrated = buildLocalQuotaUsage({
    quota,
    calls,
    now,
    dayStart,
    weekStart,
    knownCap: { usd: 1.7, rough: false, source: 'cycle', resetAt },
    tracker,
  });
  assert.equal(calibrated.estimated, true);
  assert.equal(calibrated.capSource, 'delta');
  assert.equal(calibrated.rough, true);
  assert.ok(Math.abs(calibrated.capUsd - 40) < 1e-9);
  assert.ok(Math.abs(calibrated.todayShare - 0.01) < 1e-9);
  assert.ok(Math.abs(calibrated.weekShare - 0.01) < 1e-9);

  // A valid saved cap from a *previous* cycle is still respected while waiting for deltas.
  const fromPrevCycle = buildLocalQuotaUsage({
    quota,
    calls,
    now,
    dayStart,
    weekStart,
    knownCap: { usd: 38.7, rough: false, source: 'cycle', resetAt: '2026-12-28T01:22:51.000Z' },
  });
  assert.equal(fromPrevCycle.estimated, true);
  assert.equal(fromPrevCycle.capSource, 'saved');
  assert.ok(Math.abs(fromPrevCycle.capUsd - 38.7) < 1e-9);

  // High-tier plan (e.g. ~$330 weekly cap): a single 0.37% local delta ($1.23) is enough to start rough calibration.
  const ultraTracker = {
    resetAt,
    otherDevice: false,
    last: { used: 0.2392, costUsd: 1.66, settled: true, at: new Date(now).toISOString() },
    samples: [{ deltaUsed: 0.003685, deltaCostUsd: 1.228, at: new Date(now).toISOString() }],
  };
  const ultraOut = buildLocalQuotaUsage({ quota, calls, now, dayStart, weekStart, tracker: ultraTracker });
  assert.equal(ultraOut.estimated, true);
  assert.equal(ultraOut.capSource, 'delta');
  assert.equal(ultraOut.rough, true);
  assert.ok(ultraOut.capUsd > 330 && ultraOut.capUsd < 336);
  assert.ok(ultraOut.todayShare < 0.002);
});

test('quiet startup settles tracker immediately without discarding the first quota tick', () => {
  const resetAt = '2027-01-04T01:22:51.000Z';
  const t0 = Date.parse('2026-12-29T13:00:00Z');
  let res = updateCycleTracker(null, {
    resetAt,
    usedFraction: 0.2,
    cycleCostUsd: 0.5,
    lastCallAt: t0 - SETTLE_MS - 60_000,
    fetchedAt: t0,
    now: t0,
  });
  assert.equal(res.tracker.last.settled, true);
  res = updateCycleTracker(res.tracker, {
    resetAt,
    usedFraction: 0.215,
    cycleCostUsd: 1.1,
    lastCallAt: t0 + 120_000,
    fetchedAt: t0 + 180_000,
    now: t0 + 180_000,
  });
  assert.equal(res.tracker.samples.length, 1);
  const est = estimateDeltaCap(res.tracker);
  assert.equal(est.ready, true);
  assert.ok(Math.abs(est.capUsd - 40) < 1e-9);
});

test('meaningful first tick after mid-chat startup gives a provisional rough cap, then retires once settled samples arrive', () => {
  const resetAt = '2027-01-04T01:22:51.000Z';
  const t0 = Date.parse('2026-12-29T13:13:56Z');
  let res = updateCycleTracker(null, {
    resetAt,
    usedFraction: 0.2455,
    cycleCostUsd: 2.49,
    lastCallAt: t0 - 20_000,
    fetchedAt: t0,
    now: t0,
  });
  assert.equal(res.tracker.last.settled, false);

  // First tick arrives 4.5 minutes later with real local spend -> provisional rough cap immediately available.
  res = updateCycleTracker(res.tracker, {
    resetAt,
    usedFraction: 0.2602,
    cycleCostUsd: 3.225,
    lastCallAt: t0 + 260_000,
    fetchedAt: t0 + 270_000,
    now: t0 + 270_000,
  });
  assert.equal(res.tracker.last.settled, true);
  assert.equal(res.tracker.samples.length, 1);
  assert.equal(res.tracker.samples[0].provisional, true);
  let est = estimateDeltaCap(res.tracker);
  assert.equal(est.ready, true);
  assert.equal(est.rough, true);
  assert.ok(Math.abs(est.capUsd - 50) < 1e-9);

  // Second tick (strictly settled) arrives -> supersedes the provisional sample cleanly.
  res = updateCycleTracker(res.tracker, {
    resetAt,
    usedFraction: 0.2702,
    cycleCostUsd: 4.225,
    lastCallAt: t0 + 580_000,
    fetchedAt: t0 + 600_000,
    now: t0 + 600_000,
  });
  est = estimateDeltaCap(res.tracker);
  assert.equal(est.ready, true);
  assert.equal(est.sampleCount, 1);
  assert.ok(Math.abs(est.capUsd - 100) < 1e-9);
});

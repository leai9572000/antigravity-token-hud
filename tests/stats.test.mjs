import test from 'node:test';
import assert from 'node:assert/strict';
import { summarizeSteps, summarizeTranscriptText } from '../sidecars/token_hud/stats.mjs';

const step = (overrides = {}) => ({
  source: 'MODEL',
  type: 'PLANNER_RESPONSE',
  status: 'DONE',
  model: 'gemini-4-neon-medium',
  input_tokens: 100,
  cache_read_tokens: 900,
  output_tokens: 50,
  created_at: '2026-12-24T03:00:00Z',
  ...overrides,
});

test('summarizes cache rate, context, totals and speed', () => {
  const steps = [
    { source: 'USER_EXPLICIT', type: 'USER_INPUT', created_at: '2026-12-24T03:00:00Z', content: 'hi' },
    step({ step_index: 1 }),
    { source: 'MODEL', type: 'GENERIC', created_at: '2026-12-24T03:00:05Z', content: 'tool output' },
    step({ step_index: 3, input_tokens: 200, cache_read_tokens: 800, output_tokens: 100, created_at: '2026-12-24T03:00:10Z' }),
    { source: 'MODEL', type: 'GENERIC', created_at: '2026-12-24T03:00:14Z', content: 'done' },
  ];

  const m = summarizeSteps(steps);
  assert.equal(m.found, true);
  assert.equal(m.calls, 2);
  assert.equal(m.model, 'gemini-4-neon-medium');

  assert.equal(m.lastCall.promptTokens, 1000);
  assert.equal(m.lastCall.cacheHitRate, 0.8);
  assert.equal(m.lastCall.contextTokens, 1100);
  assert.equal(m.lastCall.tps, 25);

  assert.deepEqual({ ...m.totals }, {
    uncachedInputTokens: 300,
    cacheReadTokens: 1700,
    outputTokens: 150,
    promptTokens: 2000,
    totalTokens: 2150,
    cacheHitRate: 0.85,
  });

  assert.equal(m.speed.latestTps, 25);
  assert.equal(m.speed.avgTps, 17); // 150 output over 9 seconds (rounded)
  assert.equal(m.speed.samples, 2);
});

test('ignores rows without token fields and malformed lines', () => {
  const s = summarizeTranscriptText([
    JSON.stringify(step({ input_tokens: undefined, cache_read_tokens: undefined, output_tokens: undefined })),
    JSON.stringify(step({ input_tokens: 10, cache_read_tokens: 10, output_tokens: 10 })),
    'not json',
    JSON.stringify({ source: 'MODEL', type: 'GENERIC', created_at: '2026-12-24T03:00:02Z' }),
  ].join('\n'));

  assert.equal(s.found, true);
  assert.equal(s.badLines, 1);
  assert.equal(s.lastCall.promptTokens, 20);
  assert.equal(s.lastCall.cacheHitRate, 0.5);
  assert.equal(s.lastCall.tps, 5);
});

test('empty transcripts do not throw', () => {
  const m = summarizeSteps([]);
  assert.equal(m.found, false);
  assert.equal(m.totals, null);
  assert.equal(m.lastCall, null);
  assert.equal(summarizeTranscriptText('').found, false);
});

test('a still-generating last call does not erase the previous speed sample', () => {
  const m = summarizeSteps([
    step(),
    { source: 'MODEL', type: 'GENERIC', created_at: '2026-12-24T03:00:04Z' },
    step({ step_index: 3, output_tokens: 200, created_at: '2026-12-24T03:00:10Z' }),
  ]);
  assert.equal(m.speed.latestTps, 13);
  assert.equal(m.speed.samples, 1);
  assert.equal(m.lastCall.outputTokens, 200);
  assert.equal(m.lastCall.tps, null);
});

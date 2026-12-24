import test from 'node:test';
import assert from 'node:assert/strict';
import { extractContextWindowUsage, mapQuota } from '../sidecars/token_hud/rpc.mjs';

test('reads contextWindowUsage and ignores escaped text in prompt content', () => {
  const expected = { maxContextTokens: 512000, estimatedTokensUsed: 327421, tokenGroups: [{ name: 'x', numTokens: 3 }] };
  const payload = JSON.stringify({
    update: {
      conversationId: 'abc',
      prompt: 'the text \\"contextWindowUsage\\":{\\"maxContextTokens\\":1} is not a key',
      contextWindowUsage: expected,
    },
  });
  // prefix simulates the 5-byte Connect envelope that is decoded as garbage text
  const frame = '\u0000\u0000\u0000\u0000\u0000' + payload;
  const value = extractContextWindowUsage(frame);
  assert.deepEqual(value, { maxContextTokens: 512000, estimatedTokensUsed: 327421 });
  assert.equal('tokenGroups' in value, false);
});

test('waits (undefined) until the context object is complete and skips non-properties', () => {
  const partial = '{"update":{"contextWindowUsage":{"maxContextTokens":512000,"estimatedTokensUsed":42';
  assert.equal(extractContextWindowUsage(partial), undefined);
  const complete = '{"update":{"contextWindowUsage":{"maxContextTokens":512000,"estimatedTokensUsed":42}}}';
  assert.deepEqual(extractContextWindowUsage(complete), { maxContextTokens: 512000, estimatedTokensUsed: 42 });
  assert.equal(extractContextWindowUsage('{"prompt":"\\"contextWindowUsage\\":{bad}"}'), undefined);
  assert.equal(extractContextWindowUsage('no field here'), undefined);
});

test('mapQuota keeps the Gemini pool groups and fractions', () => {
  const raw = {
    response: {
      groups: [
        {
          displayName: 'Gemini Models',
          buckets: [
            { bucketId: 'gemini-weekly', window: 'weekly', remainingFraction: 0.143, resetTime: '2026-12-28T01:22:51Z' },
            { bucketId: 'gemini-5h', window: '5h', remainingFraction: 0.595, resetTime: '2026-12-24T06:21:10Z' },
          ],
        },
        { displayName: 'Claude and GPT models', buckets: [{ window: '5h', remainingFraction: 1 }] },
      ],
    },
  };
  const quota = mapQuota(raw);
  assert.equal(quota.ok, true);
  assert.equal(quota.groups.length, 2);
  assert.equal(quota.gemini.displayName, 'Gemini Models');
  assert.deepEqual(quota.gemini.buckets.map((b) => b.window), ['weekly', '5h']);
  assert.equal(quota.gemini.buckets[0].remainingFraction, 0.143);
  assert.equal('csrf' in quota, false);
});

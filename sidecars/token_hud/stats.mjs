/**
 * Pure transcript metrics for the Token HUD.
 *
 * Antigravity writes one JSON object per line to
 *   <appData>/brain/<conversationId>/.system_generated/logs/transcript.jsonl
 *
 * Only PLANNER_RESPONSE rows that carry token fields are used. In the observed
 * format `input_tokens` is the *uncached* input, `cache_read_tokens` is the
 * prompt-cache read, and `output_tokens` is the generated output. Nothing here
 * writes files or performs network calls.
 */

const MAX_SPEED_GAP_MS = 300_000;
const MIN_SPEED_SECONDS = 0.8;
const SPEED_SAMPLES = 8;

function isFiniteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value);
}

function toMs(value) {
  if (typeof value !== 'string') return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

export function isPlannerStep(step) {
  return Boolean(step) && step.source === 'MODEL' && step.type === 'PLANNER_RESPONSE';
}

export function parseTranscriptText(text) {
  const steps = [];
  let badLines = 0;
  for (const line of String(text || '').split('\n')) {
    if (!line.trim()) continue;
    try {
      const step = JSON.parse(line);
      if (step && typeof step === 'object') steps.push(step);
    } catch {
      badLines += 1;
    }
  }
  return { steps, badLines };
}

/**
 * @param {Array<Record<string, any>>} steps transcript rows in file order
 */
export function summarizeSteps(steps) {
  const calls = [];
  const speedSamples = [];

  for (let index = 0; index < steps.length; index += 1) {
    const step = steps[index];
    if (!isPlannerStep(step)) continue;

    const uncached = isFiniteNumber(step.input_tokens) ? step.input_tokens : 0;
    const cacheRead = isFiniteNumber(step.cache_read_tokens) ? step.cache_read_tokens : 0;
    const output = isFiniteNumber(step.output_tokens) ? step.output_tokens : 0;
    const prompt = uncached + cacheRead;

    // The host's own context estimate was observed to equal the latest
    // prompt tokens plus that call's output tokens.
    const contextTokens = prompt + output;

    let tps = null;
    if (output > 0) {
      const start = toMs(step.created_at);
      const next = steps[index + 1];
      // The GENERIC row written after a planner call marks the point where the
      // model finished and the tool result (or final text) was recorded.
      if (start !== null && next && next.type === 'GENERIC') {
        const end = toMs(next.created_at);
        if (end !== null && end >= start && end - start <= MAX_SPEED_GAP_MS) {
          const seconds = Math.max(MIN_SPEED_SECONDS, (end - start) / 1000);
          tps = Math.round(output / seconds);
          speedSamples.push({ tps, output, seconds });
        }
      }
    }

    calls.push({
      index: calls.length,
      stepIndex: Number.isFinite(step.step_index) ? step.step_index : null,
      at: typeof step.created_at === 'string' ? step.created_at : null,
      model: typeof step.model === 'string' ? step.model : null,
      status: typeof step.status === 'string' ? step.status : null,
      uncachedInputTokens: uncached,
      cacheReadTokens: cacheRead,
      outputTokens: output,
      promptTokens: prompt,
      totalTokens: prompt + output,
      contextTokens,
      cacheHitRate: prompt > 0 ? cacheRead / prompt : null,
      tps,
    });
  }

  if (calls.length === 0) {
    return {
      found: false,
      calls: 0,
      model: null,
      lastCall: null,
      totals: null,
      speed: null,
      updatedAt: null,
    };
  }

  const lastCall = calls[calls.length - 1];
  const totals = { uncachedInputTokens: 0, cacheReadTokens: 0, outputTokens: 0 };
  for (const call of calls) {
    totals.uncachedInputTokens += call.uncachedInputTokens;
    totals.cacheReadTokens += call.cacheReadTokens;
    totals.outputTokens += call.outputTokens;
  }
  totals.promptTokens = totals.uncachedInputTokens + totals.cacheReadTokens;
  totals.totalTokens = totals.promptTokens + totals.outputTokens;
  totals.cacheHitRate = totals.promptTokens > 0 ? totals.cacheReadTokens / totals.promptTokens : null;

  const recent = speedSamples.slice(-SPEED_SAMPLES);
  let avgTps = null;
  if (recent.length > 0) {
    const out = recent.reduce((sum, sample) => sum + sample.output, 0);
    const seconds = recent.reduce((sum, sample) => sum + sample.seconds, 0);
    avgTps = seconds > 0 ? Math.round(out / seconds) : null;
  }

  // Latched values survive a turn that is still generating (no timing sample yet).
  const latestSample = speedSamples.length > 0 ? speedSamples[speedSamples.length - 1] : null;

  return {
    found: true,
    calls: calls.length,
    model: lastCall.model,
    lastCall,
    totals,
    speed: {
      latestTps: latestSample ? latestSample.tps : null,
      avgTps,
      samples: recent.length,
    },
    updatedAt: lastCall.at,
    latestAt: lastCall.at,
  };
}

export function summarizeTranscriptText(text) {
  const { steps, badLines } = parseTranscriptText(text);
  return { ...summarizeSteps(steps), parsedSteps: steps.length, badLines };
}

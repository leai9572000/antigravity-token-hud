/**
 * Minimal, read-only access to Antigravity's loopback RPC.
 *
 * Credentials come from the sidecar environment (ANTIGRAVITY_LS_ADDRESS /
 * ANTIGRAVITY_CSRF_TOKEN). When run outside the host (for local testing), the
 * newest ~/.gemini/antigravity/daemon/hub_*.json is used instead. Neither the
 * CSRF token nor the request bodies are ever logged or written to disk.
 */
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const SERVICE = '/exa.language_server_pb.LanguageServerService/';

function normalizeBase(address) {
  const value = String(address || '').trim();
  if (!value) return null;
  const withScheme = /^https?:\/\//i.test(value) ? value : `http://${value}`;
  try {
    const url = new URL(withScheme);
    return `${url.protocol}//${url.host}`;
  } catch {
    return null;
  }
}

function hubCredential() {
  const dir = join(homedir(), '.gemini', 'antigravity', 'daemon');
  try {
    const files = readdirSync(dir).filter((name) => name.endsWith('.json'));
    let best = null;
    for (const name of files) {
      const file = join(dir, name);
      try {
        const info = statSync(file);
        if (!best || info.mtimeMs > best.mtimeMs) best = { file, mtimeMs: info.mtimeMs };
      } catch {
        /* ignore a racing daemon file */
      }
    }
    if (!best) return null;
    const data = JSON.parse(readFileSync(best.file, 'utf8'));
    if (!data || typeof data.csrfToken !== 'string' || !Number.isFinite(data.httpPort)) return null;
    return { base: `http://127.0.0.1:${data.httpPort}`, csrf: data.csrfToken };
  } catch {
    return null;
  }
}

/** @returns {{base: string, csrf: string} | null} */
export function lsCredentials() {
  const address = normalizeBase(process.env.ANTIGRAVITY_LS_ADDRESS);
  const csrf = process.env.ANTIGRAVITY_CSRF_TOKEN;
  if (address && typeof csrf === 'string' && csrf) return { base: address, csrf };
  return hubCredential();
}

function rpcUrl(base, method) {
  return `${base}${SERVICE}${method}`;
}

export async function rpcJson(method, body = {}, timeoutMs = 8000) {
  const creds = lsCredentials();
  if (!creds) throw new Error('Antigravity 本地接口不可用（缺少凭据）');
  const res = await fetch(rpcUrl(creds.base, method), {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Connect-Protocol-Version': '1',
      'x-codeium-csrf-token': creds.csrf,
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) throw new Error(`${method} HTTP ${res.status}`);
  return await res.json();
}

/** Turn RetrieveUserQuotaSummary into the small shape the UI needs. */
export function mapQuota(raw) {
  const source = raw && typeof raw === 'object' && raw.response ? raw.response : raw;
  const groups = Array.isArray(source?.groups) ? source.groups : [];
  const out = groups.map((group) => ({
    displayName: typeof group?.displayName === 'string' ? group.displayName : '',
    description: typeof group?.description === 'string' ? group.description : '',
    buckets: Array.isArray(group?.buckets)
      ? group.buckets.map((bucket) => {
          const remaining = typeof bucket?.remainingFraction === 'number' && Number.isFinite(bucket.remainingFraction)
            ? Math.min(1, Math.max(0, bucket.remainingFraction))
            : null;
          return {
            id: typeof bucket?.bucketId === 'string' ? bucket.bucketId : '',
            displayName: typeof bucket?.displayName === 'string' ? bucket.displayName : '',
            window: typeof bucket?.window === 'string' ? bucket.window : '',
            remainingFraction: remaining,
            resetTime: typeof bucket?.resetTime === 'string' ? bucket.resetTime : null,
            description: typeof bucket?.description === 'string' ? bucket.description : '',
          };
        })
      : [],
  }));
  const gemini = out.find((group) => /gemini/i.test(group.displayName)) || out[0] || null;
  return { ok: true, groups: out, gemini, fetchedAt: new Date().toISOString() };
}

/** Read only "contextWindowUsage" out of the (large) Connect stream frame. */
export function extractContextWindowUsage(text) {
  const key = '"contextWindowUsage"';
  let from = 0;
  while (true) {
    const valueStart = text.indexOf(key, from);
    if (valueStart < 0) return undefined; // the key has not arrived yet
    from = valueStart + key.length;
    // Real JSON property, not text inside an escaped prompt string.
    if (text[valueStart - 1] === '\\') continue;
    const between = text.slice(from, from + 64);
    if (!/^\s*:\s*\{/.test(between)) continue;
    const brace = text.indexOf('{', from);
    if (brace < 0) return undefined;
    const objectText = balancedObject(text, brace);
    if (objectText === null) return undefined; // wait for more bytes
    try {
      const value = JSON.parse(objectText);
      if (value && typeof value === 'object' && typeof value.maxContextTokens === 'number') {
        return {
          maxContextTokens: value.maxContextTokens,
          estimatedTokensUsed: typeof value.estimatedTokensUsed === 'number' ? value.estimatedTokensUsed : null,
        };
      }
    } catch {
      /* not a complete object: look at the next occurrence */
    }
  }
}

function balancedObject(text, start) {
  if (text[start] !== '{') return null;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < text.length; i += 1) {
    const ch = text[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) return text.slice(start, i + 1);
    }
  }
  return null;
}

/**
 * Antigravity streams the full agent state as Connect JSON envelopes. The UI
 * context block sits near the end of the first frame, so this reads until the
 * small contextWindowUsage object is complete and then cancels the stream.
 *
 * @returns {Promise<{maxContextTokens: number, estimatedTokensUsed: number|null} | null>}
 */
export async function streamContextWindowUsage(conversationId, timeoutMs = 15000) {
  const creds = lsCredentials();
  if (!creds) throw new Error('Antigravity 本地接口不可用（缺少凭据）');
  const payload = Buffer.from(JSON.stringify({
    conversationId,
    initialStepsPageBounds: { startIndex: 0, endIndex: 1 },
    trajectoryVerbosity: 1,
    disableRehydration: true,
  }));
  const envelope = Buffer.allocUnsafe(5 + payload.length);
  envelope[0] = 0;
  envelope.writeUInt32BE(payload.length, 1);
  payload.copy(envelope, 5);

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let reader = null;
  try {
    const res = await fetch(rpcUrl(creds.base, 'StreamAgentStateUpdates'), {
      method: 'POST',
      headers: {
        'Content-Type': 'application/connect+json',
        'Connect-Protocol-Version': '1',
        'x-codeium-csrf-token': creds.csrf,
      },
      body: envelope,
      signal: controller.signal,
    });
    if (!res.ok) throw new Error(`StreamAgentStateUpdates HTTP ${res.status}`);
    if (!res.body) throw new Error('StreamAgentStateUpdates 没有响应体');
    reader = res.body.getReader();
    const decoder = new TextDecoder();
    let text = '';
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      text += decoder.decode(value, { stream: true });
      const usage = extractContextWindowUsage(text);
      if (usage) return usage;
      if (text.length > 48 * 1024 * 1024) break;
    }
    return null;
  } finally {
    clearTimeout(timer);
    try { await reader?.cancel(); } catch { /* already closed */ }
  }
}

export function quotaSummary() {
  return rpcJson('RetrieveUserQuotaSummary', {}).then(mapQuota);
}
